import React from 'react';
import { format } from 'date-fns';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import PlayersPage from '../PlayersPage';
import { setPlayers } from '../../features/players/playersSlice';
import {
  getClubDocData,
  resetFirebaseTestState,
  seedClubDoc,
  seedClubMetaDoc,
  TEST_CLUB_ID,
  ts,
} from '../../test-utils/firebaseTestHelpers';
import { __seedDoc, __getDocData, Timestamp } from '../../test-utils/fakeFirestore';
import {
  makeClubState,
  makePlayersState,
  renderWithProviders,
} from '../../test-utils/renderWithProviders';
import type { Player, SessionPlayer } from '../../types';

function makePlayer(overrides: Partial<Player> = {}): Player {
  return {
    id: 'p1',
    firstName: 'Ada',
    firstNameLower: 'ada',
    lastName: 'Lovelace',
    lastNameLower: 'lovelace',
    email: null,
    balance: 0,
    owed: 0,
    description: '',
    sessionCount: 0,
    createdAt: undefined as never,
    ...overrides,
  };
}

function makeSessionPlayer(overrides: Partial<SessionPlayer> = {}): SessionPlayer {
  return {
    id: 'p1',
    percentage: 100,
    cost: 20,
    paid: false,
    comped: false,
    highlighted: false,
    ...overrides,
  };
}

function seedSession(
  id: string,
  {
    date = ts(new Date()),
    location,
    players = [],
  }: {
    date?: ReturnType<typeof ts>;
    location?: string;
    players?: SessionPlayer[];
  } = {}
) {
  seedClubDoc('sessions', id, {
    id,
    date,
    location,
    durationHours: 2,
    courtCount: 2,
    totalCost: 20,
    totalCourtCost: 20,
    totalBirdieCost: 0,
    totalSessionCost: 20,
    birdieUsage: [],
    courtCreditUsage: [],
    players,
    createdAt: ts(new Date(2026, 0, 1)),
  });
}

function seedLedgerEntry(
  id: string,
  overrides: Record<string, unknown>
) {
  seedClubDoc('balanceLedger', id, {
    playerId: 'p1',
    sessionId: null,
    delta: 0,
    balanceBefore: 0,
    balanceAfter: 0,
    reason: 'manual',
    note: '',
    createdAt: ts(new Date(2026, 0, 1, 12, 0)),
    walletAdjustment: true,
    ...overrides,
  });
}

function renderPage({
  players,
  route = '/',
  role = 'admin',
  disabledTabs = [],
}: {
  players: Player[];
  route?: string;
  role?: 'admin' | 'superAdmin' | 'member';
  disabledTabs?: string[];
}) {
  players.forEach(({ id, ...data }) => {
    seedClubDoc('players', id, data);
  });

  return renderWithProviders(<PlayersPage />, {
    route,
    preloadedState: {
      club: makeClubState({
        currentClubId: TEST_CLUB_ID,
        role,
        clubs: [{ id: TEST_CLUB_ID, name: 'Test Club', role }],
        disabledTabs,
      }),
      players: makePlayersState(players),
    },
  });
}

beforeEach(() => {
  resetFirebaseTestState();
});

describe('PlayersPage', () => {
  it('renders the player list, owed badges, search results, and selected-player summary', async () => {
    const user = userEvent.setup();
    const players = [
      makePlayer({
        id: 'p1',
        firstName: 'Ada',
        lastName: 'Lovelace',
        balance: 12.5,
        owed: 3.5,
        description: 'League coordinator',
        sessionCount: 4,
      }),
      makePlayer({
        id: 'p2',
        firstName: 'Bea',
        firstNameLower: 'bea',
        lastName: null,
        lastNameLower: null,
        balance: -4,
      }),
    ];

    renderPage({ players });

    expect(screen.getByText('Select a player to view details.')).toBeInTheDocument();
    expect(screen.getByText('Ada Lovelace')).toBeInTheDocument();
    expect(screen.getByText('Bea')).toBeInTheDocument();
    // One combined figure per player: owed minus prepaid balance.
    expect(screen.getByText('$9.00 credit')).toBeInTheDocument();
    expect(screen.getByText('$4.00 due')).toBeInTheDocument();
    expect(screen.queryByText('$3.50 owed')).not.toBeInTheDocument();
    expect(screen.queryByText('-$4.00')).not.toBeInTheDocument();

    await user.type(screen.getByPlaceholderText(/Search by name/), 'zoe');
    expect(screen.getByText('No players matching "zoe"')).toBeInTheDocument();

    await user.clear(screen.getByPlaceholderText(/Search by name/));
    await user.click(screen.getByText('Ada Lovelace'));

    expect(await screen.findByRole('heading', { name: 'Credit' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '$9.00' })).toBeInTheDocument();
    expect(screen.getByText(/Unpaid sessions \$3\.50 · Prepaid balance \$12\.50/)).toBeInTheDocument();
    expect(await screen.findByText('No balance history yet.')).toBeInTheDocument();
    expect(await screen.findByText('No sessions attended this month.')).toBeInTheDocument();
    expect(screen.getByText('Total Sessions attended: 4')).toBeInTheDocument();
    expect(screen.getByText('League coordinator')).toBeInTheDocument();
    expect(
      await screen.findByText(new RegExp(`Sessions attended in ${new Date().getFullYear()}: 0`))
    ).toBeInTheDocument();
  });

  it('hides guests from the main roster, lists them in a collapsible Guests section, and excludes them from the default payer dropdown', async () => {
    const user = userEvent.setup();
    const players = [
      makePlayer({ id: 'p1', firstName: 'Ada', lastName: 'Lovelace' }),
      makePlayer({ id: 'p2', firstName: 'Random', lastName: 'Guest', isGuest: true }),
    ];

    renderPage({ players });

    // The guest is hidden from the main list until the section is expanded.
    expect(screen.queryByText('Random Guest')).not.toBeInTheDocument();
    expect(screen.getByText(/Guests \(1\)/)).toBeInTheDocument();

    await user.click(screen.getByText(/Guests \(1\)/));
    expect(screen.getByText('Random Guest')).toBeInTheDocument();

    // Guests still have their own balance page like any other player.
    await user.click(screen.getByText('Random Guest'));
    expect(await screen.findByText('No balance history yet.')).toBeInTheDocument();

    // But a guest can never be picked as someone else's default payer.
    await user.click(screen.getByText('Ada Lovelace'));
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    const defaultPayerSelect = screen.getByLabelText('Default payer');
    expect(within(defaultPayerSelect).queryByText('Random Guest')).not.toBeInTheDocument();
  });

  it('lets an admin convert a guest into a regular player via the edit-form checkbox, keeping their balance and history', async () => {
    const user = userEvent.setup();
    const players = [
      makePlayer({ id: 'p2', firstName: 'Random', lastName: 'Guest', isGuest: true, balance: 15 }),
    ];

    renderPage({ players, route: '/?playerId=p2' });
    await screen.findByText('No balance history yet.');

    expect(screen.getByText('Guest')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    const guestCheckbox = screen.getByRole('checkbox', { name: /Guest \/ non-regular player/ });
    expect(guestCheckbox).toBeChecked();
    await user.click(guestCheckbox);
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(getClubDocData('players', 'p2')).toMatchObject({
        isGuest: false,
        firstName: 'Random',
        lastName: 'Guest',
        balance: 15,
      });
    });
  });

  it('lets an admin mark a regular player as a guest via the edit-form checkbox', async () => {
    const user = userEvent.setup();
    const players = [
      makePlayer({ id: 'p1', firstName: 'Ada', lastName: 'Lovelace' }),
    ];

    renderPage({ players, route: '/?playerId=p1' });
    await screen.findByText('No balance history yet.');

    expect(screen.queryByText('Guest')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    const guestCheckbox = screen.getByRole('checkbox', { name: /Guest \/ non-regular player/ });
    expect(guestCheckbox).not.toBeChecked();
    await user.click(guestCheckbox);
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(getClubDocData('players', 'p1')).toMatchObject({ isGuest: true });
    });
  });

  it('rejects an edited email already used by another player, without touching this one\'s own unchanged email', async () => {
    const user = userEvent.setup();
    const players = [
      makePlayer({ id: 'p1', firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com' }),
      makePlayer({ id: 'p2', firstName: 'Bea', firstNameLower: 'bea', lastName: null, lastNameLower: null, email: 'bea@example.com' }),
    ];

    renderPage({ players, route: '/?playerId=p1' });
    await screen.findByText('No balance history yet.');

    await user.click(screen.getByRole('button', { name: 'Edit' }));
    // Re-saving the player's own unchanged email must not flag itself as a duplicate.
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument());

    await user.click(screen.getByRole('button', { name: 'Edit' }));
    const emailInput = screen.getByLabelText('Email');
    await user.clear(emailInput);
    await user.type(emailInput, 'BEA@example.com');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText(/Another player already uses "BEA@example.com"/)).toBeInTheDocument();
    expect(getClubDocData('players', 'p1')).toMatchObject({ email: 'ada@example.com' });
  });

  it('assigns another player as the selected player default payer', async () => {
    const user = userEvent.setup();
    const players = [
      makePlayer({ id: 'p1', firstName: 'Ada', lastName: 'Lovelace' }),
      makePlayer({ id: 'p2', firstName: 'Grace', firstNameLower: 'grace', lastName: 'Hopper', lastNameLower: 'hopper' }),
    ];

    renderPage({ players, route: '/?playerId=p1' });
    await screen.findByText('No balance history yet.');

    await user.click(screen.getByRole('button', { name: 'Edit' }));
    const payerSelect = screen.getByRole('combobox', { name: 'Default payer' });
    expect(screen.queryByRole('option', { name: 'Ada Lovelace' })).not.toBeInTheDocument();
    await user.selectOptions(payerSelect, 'p2');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(getClubDocData('players', 'p1')).toMatchObject({
      defaultPayerId: 'p2',
    }));
  });

  it('sets default comped and clears any default payer, since the two are mutually exclusive', async () => {
    const user = userEvent.setup();
    const players = [
      makePlayer({ id: 'p1', firstName: 'Ada', lastName: 'Lovelace', defaultPayerId: 'p2' }),
      makePlayer({ id: 'p2', firstName: 'Grace', firstNameLower: 'grace', lastName: 'Hopper', lastNameLower: 'hopper' }),
    ];

    renderPage({ players, route: '/?playerId=p1' });
    await screen.findByText('No balance history yet.');

    await user.click(screen.getByRole('button', { name: 'Edit' }));
    const payerSelect = screen.getByRole('combobox', { name: 'Default payer' });
    expect(payerSelect).toHaveValue('p2');
    const compedCheckbox = screen.getByRole('checkbox', { name: 'Default comped' });
    await user.click(compedCheckbox);
    expect(payerSelect).toBeDisabled();
    expect(payerSelect).toHaveValue('');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(getClubDocData('players', 'p1')).toMatchObject({
      defaultComped: true,
      defaultPayerId: null,
    }));
  });

  it('shows "Default comped: Yes" and disables re-selecting a default payer for a default-comped player', async () => {
    const user = userEvent.setup();
    const players = [
      makePlayer({ id: 'p1', firstName: 'Ada', lastName: 'Lovelace', defaultComped: true }),
      makePlayer({ id: 'p2', firstName: 'Grace', firstNameLower: 'grace', lastName: 'Hopper', lastNameLower: 'hopper' }),
    ];

    renderPage({ players, route: '/?playerId=p1' });
    await screen.findByText('No balance history yet.');

    expect(screen.getByText('Default comped: Yes')).toBeInTheDocument();
    expect(screen.getByText('Default payer: N/A (default comped)')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.getByRole('checkbox', { name: 'Default comped' })).toBeChecked();
    expect(screen.getByRole('combobox', { name: 'Default payer' })).toBeDisabled();
  });

  it('sorts players by combined amount due and by credit', async () => {
    const user = userEvent.setup();
    const players = [
      makePlayer({ id: 'p1', firstName: 'Ada', lastName: null, balance: 10 }),
      makePlayer({
        id: 'p2',
        firstName: 'Bea',
        firstNameLower: 'bea',
        lastName: null,
        balance: -4,
      }),
      makePlayer({
        id: 'p3',
        firstName: 'Cora',
        firstNameLower: 'cora',
        lastName: null,
        owed: 8,
      }),
      makePlayer({
        id: 'p4',
        firstName: 'Dina',
        firstNameLower: 'dina',
        lastName: null,
        balance: -12,
        owed: 3,
      }),
    ];

    renderPage({ players });

    const playerList = screen.getByText('Ada').closest('.list-group');
    expect(playerList).not.toBeNull();
    const listedNames = () =>
      within(playerList as HTMLElement).getAllByRole('button').map(item => item.textContent);

    expect(listedNames()).toEqual(['Ada$10.00 credit', 'Bea$4.00 due', 'Cora$8.00 due', 'Dina$15.00 due']);

    await user.selectOptions(screen.getByRole('combobox', { name: 'Sort players' }), 'due');
    expect(listedNames()).toEqual(['Dina$15.00 due', 'Cora$8.00 due', 'Bea$4.00 due', 'Ada$10.00 credit']);

    await user.selectOptions(screen.getByRole('combobox', { name: 'Sort players' }), 'credit');
    expect(listedNames()).toEqual(['Ada$10.00 credit', 'Bea$4.00 due', 'Cora$8.00 due', 'Dina$15.00 due']);
  });

  it('flags debt as overdue once the oldest unpaid session passes the club threshold', async () => {
    const user = userEvent.setup();
    seedClubMetaDoc(TEST_CLUB_ID, { name: 'Test Club', playerOverdueDays: 5 });
    const daysAgo = (n: number) => { const d = new Date(); d.setDate(d.getDate() - n); d.setHours(0, 0, 0, 0); return d; };
    const unpaid = (id: string, cost: number): SessionPlayer => ({
      id, percentage: 100, cost, paid: false, paidVia: null, comped: false, highlighted: false,
    });
    seedSession('old', { date: ts(daysAgo(9)), players: [unpaid('p1', 8)] });
    seedSession('recent', { date: ts(daysAgo(2)), players: [unpaid('p2', 6)] });
    renderPage({
      players: [
        makePlayer({ id: 'p1', firstName: 'Ada', lastName: null, owed: 8 }),
        makePlayer({ id: 'p2', firstName: 'Bea', firstNameLower: 'bea', lastName: null, owed: 6 }),
      ],
    });

    expect(await screen.findByText('$8.00 due · 9d')).toHaveClass('bg-danger');
    expect(screen.getByText('$6.00 due')).toHaveClass('bg-warning');

    await user.click(screen.getByLabelText('Overdue only (unpaid > 5 days)'));
    expect(screen.getByText('Ada')).toBeInTheDocument();
    expect(screen.queryByText('Bea')).not.toBeInTheDocument();
  });

  it('loads wallet-only balance history and the selected player’s sessions', async () => {
    const now = new Date();
    const currentMonthSession = new Date(now.getFullYear(), now.getMonth(), 14, 19, 30);
    const previousMonthSession = new Date(now.getFullYear(), now.getMonth() - 1, 9, 19, 30);
    const previousYearSession = new Date(now.getFullYear() - 1, now.getMonth(), 5, 19, 30);
    const newestLedgerDate = new Date(now.getFullYear(), now.getMonth(), 20, 18, 45);
    const middleLedgerDate = new Date(now.getFullYear(), now.getMonth(), 19, 17, 15);
    const oldestLedgerDate = new Date(now.getFullYear(), now.getMonth(), 18, 16, 0);

    const players = [
      makePlayer({ id: 'p1', balance: 30, sessionCount: 7 }),
      makePlayer({
        id: 'p2',
        firstName: 'Grace',
        firstNameLower: 'grace',
        lastName: 'Hopper',
        lastNameLower: 'hopper',
        balance: 40,
      }),
    ];

    seedLedgerEntry('l1', {
      playerId: 'p1',
      reason: 'manual-excluded',
      delta: -5,
      balanceBefore: 15,
      balanceAfter: 10,
      note: 'Fix scoring import',
      createdAt: ts(newestLedgerDate),
    });
    seedLedgerEntry('l2', {
      playerId: 'p1',
      reason: 'manual',
      delta: 20,
      balanceBefore: 10,
      balanceAfter: 30,
      note: 'Cash top-up',
      createdAt: ts(middleLedgerDate),
      voided: true,
      voidedNote: 'Entered twice',
    });
    seedLedgerEntry('l3', {
      playerId: 'p1',
      reason: 'settlement',
      delta: -15,
      balanceBefore: 30,
      balanceAfter: 15,
      note: 'Settled from prepaid balance — session on current month date',
      createdAt: ts(oldestLedgerDate),
    });
    seedLedgerEntry('l4', {
      playerId: 'p1',
      reason: 'payment',
      delta: 15,
      balanceBefore: 30,
      balanceAfter: 30,
      note: 'Paid by e-Transfer',
      createdAt: ts(new Date(now.getFullYear(), now.getMonth(), 17, 12, 0)),
    });
    seedLedgerEntry('l5', {
      playerId: 'p1',
      reason: 'manual',
      delta: 9,
      balanceBefore: 30,
      balanceAfter: 30,
      note: 'Owner-only record',
      walletAdjustment: false,
      createdAt: ts(new Date(now.getFullYear(), now.getMonth(), 16, 12, 0)),
    });

    seedSession('s1', {
      date: ts(currentMonthSession),
      location: 'Community Centre',
      players: [makeSessionPlayer({ id: 'p1', cost: 15 })],
    });
    seedSession('s2', {
      date: ts(previousMonthSession),
      players: [makeSessionPlayer({ id: 'p1', cost: 9 })],
    });
    seedSession('s3', {
      date: ts(previousYearSession),
      players: [makeSessionPlayer({ id: 'p1', cost: 11 })],
    });

    renderPage({ players, route: '/?playerId=p1' });

    expect(await screen.findByText('Manual (off payout)')).toBeInTheDocument();
    expect(screen.getByText('Undone')).toBeInTheDocument();
    expect(screen.getByText(format(newestLedgerDate, 'MMM d, yy h:mm a'))).toBeInTheDocument();
    expect(screen.queryByText('Paid by e-Transfer')).not.toBeInTheDocument();
    expect(screen.queryByText('Owner-only record')).not.toBeInTheDocument();

    const table = screen.getByRole('table');
    expect(table.parentElement).toHaveClass('table-responsive');
    expect(within(table).getByRole('columnheader', { name: 'Note' })).toHaveClass('player-balance-history-note');
    const rows = within(table).getAllByRole('row').slice(1);
    expect(within(rows[0]).getByText('Fix scoring import')).toBeInTheDocument();
    expect(within(rows[0]).getByText('Fix scoring import')).toHaveClass('player-balance-history-note');
    expect(within(rows[1]).getByText('Cash top-up')).toBeInTheDocument();
    expect(within(rows[2]).getByText('Settled from prepaid balance — session on current month date')).toBeInTheDocument();
    expect(within(rows[2]).getByText('Session')).toBeInTheDocument();

    expect(
      await screen.findByText(new RegExp(`Sessions attended in ${now.getFullYear()}: 2`))
    ).toBeInTheDocument();
    const sessionLink = await screen.findByRole('link', {
      name: format(currentMonthSession, 'MMM d, yyyy'),
    });
    expect(sessionLink).toHaveAttribute('href', `/?date=${format(currentMonthSession, 'yyyy-MM-dd')}`);
    expect(screen.getByText('at Community Centre')).toBeInTheDocument();
    expect(screen.queryByText(format(previousMonthSession, 'MMM d, yyyy'))).not.toBeInTheDocument();
  });

  it('opens linked balance-history sessions in a read-only popup', async () => {
    const user = userEvent.setup();
    const sessionDate = new Date(2026, 2, 10, 19, 30);
    const players = [makePlayer({ id: 'p1', balance: 30 })];

    seedSession('s1', {
      date: ts(sessionDate),
      location: 'Community Centre',
      players: [makeSessionPlayer({ id: 'p1', cost: 15 })],
    });
    seedLedgerEntry('l1', {
      playerId: 'p1',
      sessionId: 's1',
      reason: 'settlement',
      delta: -15,
      balanceBefore: 30,
      balanceAfter: 15,
      note: 'Settled from prepaid balance — session on Mar 10, 2026',
      createdAt: ts(new Date(2026, 2, 11)),
    });

    renderPage({ players, route: '/?playerId=p1' });

    await user.click(await screen.findByRole('button', {
      name: format(sessionDate, 'MMM d, yyyy'),
    }));

    const dialog = screen.getByRole('dialog');
    expect(dialog).toBeInTheDocument();
    expect(within(dialog).getByText(`Session — ${format(sessionDate, 'MMMM d, yyyy')}`)).toBeInTheDocument();
    expect(within(dialog).getByText('Community Centre')).toBeInTheDocument();
    expect(within(dialog).queryByText('Duration')).not.toBeInTheDocument();
    expect(within(dialog).getByText('Ada Lovelace cost')).toBeInTheDocument();
    expect(within(dialog).getByText('$15.00')).toBeInTheDocument();
    expect(within(dialog).getByText('Unpaid')).toBeInTheDocument();
    expect(within(dialog).getByRole('link', { name: 'Open in calendar' })).toHaveAttribute(
      'href',
      `/?date=${format(sessionDate, 'yyyy-MM-dd')}`
    );

    await user.click(within(dialog).getByText('Close'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Credit' })).toBeInTheDocument();
  });

  it('puts the session date, location, and cost above a two-column payment grid after selecting a player', async () => {
    const user = userEvent.setup();
    const sessionDate = new Date();
    seedSession('s1', {
      date: ts(sessionDate),
      location: 'Community Centre',
      players: [makeSessionPlayer()],
    });
    renderPage({
      players: [
        makePlayer(),
        makePlayer({ id: 'p2', firstName: 'Bea', lastName: null, balance: 100 }),
      ],
    });

    expect(screen.queryByRole('button', { name: 'Unpaid' })).not.toBeInTheDocument();
    await user.click(screen.getByText('Ada Lovelace'));

    const unpaid = await screen.findByRole('button', { name: 'Unpaid' });
    const grid = unpaid.closest('.settlement-button-grid') as HTMLElement;
    expect(grid).toBeInTheDocument();
    expect(grid).toHaveClass('player-settlement-button-grid');
    expect(grid).not.toHaveClass('btn-group');
    const header = grid.previousElementSibling as HTMLElement;
    expect(header).toHaveClass('d-flex', 'justify-content-between');
    expect(within(header).getByRole('link', { name: format(sessionDate, 'MMM d, yyyy') })).toBeInTheDocument();
    expect(within(header).getByText('at Community Centre')).toBeInTheDocument();
    expect(within(header).getByText('$20.00')).toBeInTheDocument();
    expect(within(header).queryByRole('button')).not.toBeInTheDocument();
    ['Unpaid', 'Paid by', 'Comp', 'Balance', 'e-Trans'].forEach(name => {
      expect(within(grid).getByRole('button', { name })).toHaveClass('w-100');
    });
    const paidBy = within(grid).getByRole('button', { name: 'Paid by' });
    expect(paidBy.closest('.btn-group')).toHaveClass('w-100');
    expect(paidBy.style.maxWidth).toBe('');
  });

  it('settles selected-player dues from another player via the payment grid', async () => {
    const user = userEvent.setup();
    const payerName = 'Beatrice With a Very Long Family Name';
    seedSession('s1', { players: [makeSessionPlayer({ paidVia: null })] });
    renderPage({
      players: [
        makePlayer({ owed: 20 }),
        makePlayer({ id: 'p2', firstName: 'Beatrice', lastName: 'With a Very Long Family Name', balance: 100 }),
      ],
    });
    await user.click(screen.getByText('Ada Lovelace'));
    const paidBy = await screen.findByRole('button', { name: 'Paid by' });
    const grid = paidBy.closest('.settlement-button-grid') as HTMLElement;
    await user.click(paidBy);
    await user.click(within(grid).getByRole('button', { name: `${payerName} $100.00` }));

    await waitFor(() => {
      expect(getClubDocData('sessions', 's1')?.players).toEqual([
        expect.objectContaining({ paid: true, paidVia: 'transfer', paidBy: 'p2' }),
      ]);
    });
    expect(getClubDocData('players', 'p2')).toMatchObject({ balance: 80 });
    const payerButton = await within(grid).findByRole('button', { name: payerName });
    expect(payerButton).toHaveClass('w-100', 'text-truncate', 'btn-primary');
    expect(payerButton.closest('.settlement-button-grid')).toBeInTheDocument();
    expect(payerButton.style.maxWidth).toBe('');
  });

  it('keeps the longer Gmail e-Transfer label full-width in the payment grid instead of plain Balance', async () => {
    const now = new Date();
    const currentMonthSession = new Date(now.getFullYear(), now.getMonth(), 14, 19, 30);
    const players = [makePlayer({ id: 'p1', balance: 30 })];

    seedSession('s1', {
      date: ts(currentMonthSession),
      players: [makeSessionPlayer({
        id: 'p1', cost: 15, paid: true, paidVia: 'balance', settledByEtransferImportId: 'msg-1',
      })],
    });

    renderPage({ players, route: '/?playerId=p1' });

    const gmailButton = await screen.findByRole('button', { name: 'Gmail e-Transfer' });
    expect(gmailButton).toHaveClass('w-100', 'btn-primary');
    expect(gmailButton.closest('.settlement-button-grid')).toBeInTheDocument();
    expect(gmailButton).toHaveAttribute('title', 'Automatically settled from balance funded by a Gmail e-Transfer');
    expect(screen.queryByRole('button', { name: 'Balance' })).not.toBeInTheDocument();
  });

  it('warns before a Balance settlement would overdraw the selected player', async () => {
    const user = userEvent.setup();
    const sessionDate = new Date(new Date().getFullYear(), new Date().getMonth(), 14, 19, 30);
    const players = [makePlayer({ id: 'p1', balance: 10, owed: 15 })];
    seedSession('s1', {
      date: ts(sessionDate),
      players: [makeSessionPlayer({ id: 'p1', cost: 15, paid: false, paidVia: null })],
    });
    const confirm = jest.spyOn(window, 'confirm').mockReturnValue(false);

    renderPage({ players, route: '/?playerId=p1' });
    await user.click(await screen.findByRole('button', { name: 'Balance' }));

    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('will go to $-5.00 (negative)'));
    expect(getClubDocData('sessions', 's1')?.players).toEqual([
      expect.objectContaining({ paid: false, paidVia: null }),
    ]);
    confirm.mockRestore();
  });

  it('validates manual balance adjustments before submitting', async () => {
    const user = userEvent.setup();
    const players = [makePlayer({ id: 'p1', balance: 20 })];

    renderPage({ players, route: '/?playerId=p1' });

    const amountInput = screen.getByPlaceholderText('Amount');
    const reasonInput = screen.getByPlaceholderText(/Reason \(e\.g\., Cash Payment\)/);
    expect(await screen.findByText('No balance history yet.')).toBeInTheDocument();

    await user.type(amountInput, '0');
    await user.type(reasonInput, 'Cash top-up');
    await user.click(screen.getByRole('button', { name: 'Update Balance' }));
    expect(await screen.findByText('Enter a valid positive amount.')).toBeInTheDocument();

    await user.clear(amountInput);
    await user.type(amountInput, '5');
    await user.clear(reasonInput);
    await user.click(screen.getByRole('button', { name: 'Update Balance' }));
    expect(await screen.findByText('Reason is required.')).toBeInTheDocument();
    expect(getClubDocData('players', 'p1')).toMatchObject({ balance: 20 });
    expect(getClubDocData('balanceLedger', 'auto-id-1')).toBeUndefined();
  });

  it('rejects a negative amount instead of silently flipping credit/debit', async () => {
    const user = userEvent.setup();
    const players = [makePlayer({ id: 'p1', balance: 20 })];

    renderPage({ players, route: '/?playerId=p1' });
    await screen.findByText('No balance history yet.');

    await user.type(screen.getByPlaceholderText('Amount'), '-5');
    await user.type(screen.getByPlaceholderText(/Reason \(e\.g\., Cash Payment\)/), 'Oops');
    await user.click(screen.getByRole('button', { name: 'Update Balance' }));

    expect(await screen.findByText('Enter a valid positive amount.')).toBeInTheDocument();
    expect(getClubDocData('players', 'p1')).toMatchObject({ balance: 20 });
  });

  it('warns before a manual debit would overdraw the player, and Cancel stops the write', async () => {
    const user = userEvent.setup();
    const players = [makePlayer({ id: 'p1', balance: 10 })];
    const confirm = jest.spyOn(window, 'confirm').mockReturnValue(false);

    renderPage({ players, route: '/?playerId=p1' });
    await screen.findByText('No balance history yet.');

    await user.click(screen.getByRole('button', { name: 'Add (+)' }));
    await user.click(screen.getByText('Deduct from balance (-)'));
    await user.type(screen.getByPlaceholderText('Amount'), '15');
    await user.type(screen.getByPlaceholderText(/Reason \(e\.g\., Cash Payment\)/), 'Correction');
    await user.click(screen.getByRole('button', { name: 'Update Balance' }));

    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('will leave them at $-5.00 (negative)'));
    expect(getClubDocData('players', 'p1')).toMatchObject({ balance: 10 });
    expect(getClubDocData('balanceLedger', 'auto-id-1')).toBeUndefined();
    confirm.mockRestore();
  });

  it('records an included-in-payout manual credit and resets the form', async () => {
    const user = userEvent.setup();
    const players = [makePlayer({ id: 'p1', balance: 20 })];

    renderPage({ players, route: '/?playerId=p1' });

    const amountInput = screen.getByPlaceholderText('Amount') as HTMLInputElement;
    const reasonInput = screen.getByPlaceholderText(/Reason \(e\.g\., Cash Payment\)/);

    expect(await screen.findByText('No balance history yet.')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Include in owner payout' })).toBeChecked();

    await user.type(amountInput, '7.5');
    await user.type(reasonInput, '  Cash top-up  ');
    await user.click(screen.getByRole('button', { name: 'Update Balance' }));

    await waitFor(() => expect(getClubDocData('players', 'p1')).toMatchObject({ balance: 27.5 }));
    expect(getClubDocData('balanceLedger', 'auto-id-1')).toMatchObject({
      playerId: 'p1',
      sessionId: null,
      delta: 7.5,
      balanceBefore: 20,
      balanceAfter: 27.5,
      reason: 'manual',
      note: 'Cash top-up',
      walletAdjustment: true,
      createdAt: expect.any(Timestamp),
    });
    expect(await screen.findByText('Cash top-up')).toBeInTheDocument();
    expect(reasonInput).toHaveValue('');
    expect(amountInput.value).toBe('');
  });

  it('records an off-payout manual debit when the checkbox is unchecked', async () => {
    const user = userEvent.setup();
    const players = [makePlayer({ id: 'p1', balance: 20 })];

    renderPage({ players, route: '/?playerId=p1' });

    expect(await screen.findByText('No balance history yet.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Add (+)' }));
    await user.click(screen.getByText('Deduct from balance (-)'));
    await user.clear(screen.getByPlaceholderText('Amount'));
    await user.type(screen.getByPlaceholderText('Amount'), '5');
    await user.type(screen.getByPlaceholderText(/Reason \(e\.g\., Cash Payment\)/), 'Correction');
    await user.click(screen.getByRole('checkbox', { name: 'Include in owner payout' }));
    await user.click(screen.getByRole('button', { name: 'Update Balance' }));

    await waitFor(() => expect(getClubDocData('players', 'p1')).toMatchObject({ balance: 15 }));
    expect(getClubDocData('balanceLedger', 'auto-id-1')).toMatchObject({
      playerId: 'p1',
      delta: -5,
      balanceBefore: 20,
      balanceAfter: 15,
      reason: 'manual-excluded',
      note: 'Correction',
    });
    expect(await screen.findByText('Manual (off payout)')).toBeInTheDocument();
  });

  it('stacks quick-add clicks (clicking +10 twice gives 20) and switches to credit', async () => {
    const user = userEvent.setup();
    const players = [makePlayer({ id: 'p1', balance: 20 })];

    renderPage({ players, route: '/?playerId=p1' });

    expect(await screen.findByText('No balance history yet.')).toBeInTheDocument();
    const amountInput = screen.getByPlaceholderText('Amount') as HTMLInputElement;

    // Switch to debit first, to prove the quick-add button flips it back to credit
    // and starts fresh rather than subtracting from a deduction.
    await user.click(screen.getByRole('button', { name: 'Add (+)' }));
    await user.click(screen.getByText('Deduct from balance (-)'));

    await user.click(screen.getByRole('button', { name: '+10' }));
    expect(amountInput.value).toBe('10');
    expect(screen.getByRole('button', { name: 'Add (+)' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '+10' }));
    expect(amountInput.value).toBe('20');

    await user.click(screen.getByRole('button', { name: '+50' }));
    expect(amountInput.value).toBe('70');

    await user.type(screen.getByPlaceholderText(/Reason \(e\.g\., Cash Payment\)/), 'Quick top-up');
    await user.click(screen.getByRole('button', { name: 'Update Balance' }));

    await waitFor(() => expect(getClubDocData('players', 'p1')).toMatchObject({ balance: 90 }));
    expect(getClubDocData('balanceLedger', 'auto-id-1')).toMatchObject({ delta: 70 });
  });

  it('fills the reason field with a quick "Cash Payment" or "E-Transfer Payment" button', async () => {
    const user = userEvent.setup();
    const players = [makePlayer({ id: 'p1', balance: 20 })];

    renderPage({ players, route: '/?playerId=p1' });
    await screen.findByText('No balance history yet.');

    const reasonInput = screen.getByPlaceholderText(/Reason \(e\.g\., Cash Payment\)/) as HTMLInputElement;

    const cashButton = screen.getByRole('button', { name: 'Cash Payment' });
    const etransferButton = screen.getByRole('button', { name: 'E-Transfer Payment' });
    expect(cashButton).toHaveClass('btn-outline-success');
    expect(etransferButton).toHaveClass('btn-outline-success');

    await user.click(cashButton);
    expect(reasonInput.value).toBe('Cash Payment');
    expect(cashButton).toHaveClass('btn-success');
    expect(etransferButton).toHaveClass('btn-outline-success');

    await user.click(etransferButton);
    expect(reasonInput.value).toBe('E-Transfer Payment');
    expect(cashButton).toHaveClass('btn-outline-success');
    expect(etransferButton).toHaveClass('btn-success');

    await user.type(screen.getByPlaceholderText('Amount'), '15');
    await user.click(screen.getByRole('button', { name: 'Update Balance' }));

    await waitFor(() => expect(getClubDocData('players', 'p1')).toMatchObject({ balance: 35 }));
    expect(getClubDocData('balanceLedger', 'auto-id-1')).toMatchObject({ note: 'E-Transfer Payment' });
  });

  it('shows the include-in-payout checkbox only when the Payout tab is enabled', async () => {
    const { unmount } = renderPage({
      players: [makePlayer({ id: 'p1' })],
      route: '/?playerId=p1',
    });

    expect(await screen.findByText('No balance history yet.')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Include in owner payout' })).toBeInTheDocument();
    unmount();

    renderPage({
      players: [makePlayer({ id: 'p1' })],
      route: '/?playerId=p1',
      disabledTabs: ['payout'],
    });

    expect(await screen.findByText('No balance history yet.')).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: 'Include in owner payout' })).not.toBeInTheDocument();
  });

  it('excludes a manual balance adjustment from payout when the Payout tab is disabled', async () => {
    const user = userEvent.setup();
    const players = [makePlayer({ id: 'p1', balance: 20 })];

    renderPage({ players, route: '/?playerId=p1', disabledTabs: ['payout'] });
    await screen.findByText('No balance history yet.');
    expect(screen.queryByRole('checkbox', { name: 'Include in owner payout' })).not.toBeInTheDocument();

    await user.type(screen.getByPlaceholderText('Amount'), '10');
    await user.type(screen.getByPlaceholderText(/Reason \(e\.g\., Cash Payment\)/), 'Cash top-up');
    await user.click(screen.getByRole('button', { name: 'Update Balance' }));

    await waitFor(() => expect(getClubDocData('players', 'p1')).toMatchObject({ balance: 30 }));
    expect(getClubDocData('balanceLedger', 'auto-id-1')).toMatchObject({ reason: 'manual-excluded' });
  });

  it('adds a player through the modal and shows them once the players slice refreshes', async () => {
    const user = userEvent.setup();
    const existingPlayer = makePlayer({ id: 'p1', balance: 5 });
    const { store } = renderPage({ players: [existingPlayer] });

    await user.click(screen.getByRole('button', { name: /Add New Player/ }));

    const dialog = await screen.findByRole('dialog');
    const modalTextboxes = within(dialog).getAllByRole('textbox');
    const firstNameInput = modalTextboxes[0];
    const lastNameInput = modalTextboxes[1];
    const emailInput = modalTextboxes[2];
    const descriptionInput = modalTextboxes[3];
    const balanceInput = within(dialog).getByRole('spinbutton');

    await user.type(firstNameInput, 'Grace');
    await user.type(lastNameInput, 'Hopper');
    await user.type(emailInput, 'grace@example.com');
    await user.clear(balanceInput);
    await user.type(balanceInput, '12');
    await user.type(descriptionInput, 'Regular guest');
    await user.click(within(dialog).getByRole('button', { name: 'Add Player' }));

    await waitFor(() => expect(getClubDocData('players', 'auto-id-1')).toMatchObject({
      firstName: 'Grace',
      firstNameLower: 'grace',
      lastName: 'Hopper',
      lastNameLower: 'hopper',
      email: 'grace@example.com',
      balance: 12,
      owed: 0,
      description: 'Regular guest',
      sessionCount: 0,
      createdAt: expect.any(Timestamp),
    }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    const createdPlayer = getClubDocData('players', 'auto-id-1');
    expect(createdPlayer).toBeDefined();
    await act(async () => {
      store.dispatch(setPlayers([
        existingPlayer,
        { id: 'auto-id-1', ...(createdPlayer as Omit<Player, 'id'>) } as Player,
      ]));
    });

    expect(await screen.findAllByText('Grace Hopper')).toHaveLength(2);
    expect(await screen.findByText('No balance history yet.')).toBeInTheDocument();
    expect(screen.getByText('Regular guest')).toBeInTheDocument();
  });

  it('removes a player and unlinks any member who was linked to them', async () => {
    const user = userEvent.setup();
    const players = [makePlayer({ id: 'p1', firstName: 'Jamie', lastName: 'Lee' })];
    __seedDoc(`clubs/${TEST_CLUB_ID}/members/member-1`, { role: 'member', playerId: 'p1' });

    renderPage({ players, route: '/?playerId=p1' });
    await screen.findByText('No balance history yet.');

    await user.click(screen.getByRole('button', { name: 'Remove Player' }));
    await user.click(await screen.findByRole('button', { name: 'Remove' }));

    await waitFor(() => expect(getClubDocData('players', 'p1')).toBeUndefined());
    expect(__getDocData(`clubs/${TEST_CLUB_ID}/members/member-1`)).toMatchObject({ role: 'member', playerId: null });
  });

  it('does not itself gate balance-adjustment controls by role (protection lives one level up)', async () => {
    // PlayersPage has no internal admin check — but it's only ever reachable via
    // the "/players" route, which App.tsx wraps in <RequireAdmin> (reactive to
    // role changes), so a non-admin can never actually load this page in the
    // real app. This test documents that intentionally, so a future refactor
    // that removes the route guard without adding an in-page check doesn't
    // silently regress into a real exposure.
    renderPage({
      players: [makePlayer({ id: 'p1' })],
      route: '/?playerId=p1',
      role: 'member',
    });

    expect(await screen.findByText('No balance history yet.')).toBeInTheDocument();
    expect(screen.getByText('Adjust Balance')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Update Balance' })).toBeInTheDocument();
  });
});
