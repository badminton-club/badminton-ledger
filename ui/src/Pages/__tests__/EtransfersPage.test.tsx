import React from 'react';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import EtransfersPage from '../EtransfersPage';
import { renderWithProviders, makeClubState, makePlayersState } from '../../test-utils/renderWithProviders';
import {
  resetFirebaseTestState,
  seedClubDoc,
  seedClubMetaDoc,
  getClubMetaDocData,
  getClubDocData,
  setCurrentUser,
  ts,
} from '../../test-utils/firebaseTestHelpers';
import {
  searchEtransferEmails,
  getDefaultEtransferSearchAfterDate,
  parseEtransferMessage,
  getGmailConnectionStatus,
  startGmailConnection,
  disconnectGmail,
  GmailConnectionRequiredError,
} from '../../services/firebase/gmail';
import { setCurrentClub } from '../../features/club/clubSlice';
import {
  rejectEtransferImport,
  dismissEtransferImport,
  resolveEtransferSearchAfterDate,
} from '../../services/firebase';
import type { Player } from '../../types';

jest.mock('../../services/firebase/gmail', () => {
  const actual = jest.requireActual('../../services/firebase/gmail');
  return {
    ...actual,
    searchEtransferEmails: jest.fn(),
    getGmailConnectionStatus: jest.fn(),
    startGmailConnection: jest.fn(),
    disconnectGmail: jest.fn(),
  };
});

jest.mock('../../services/firebase', () => ({
  ...jest.requireActual('../../services/firebase'),
  rejectEtransferImport: jest.fn(),
  dismissEtransferImport: jest.fn(),
}));

function makePlayer(overrides: Partial<Player> = {}): Player {
  return {
    id: 'p1',
    firstName: 'Cai',
    firstNameLower: 'cai',
    lastName: 'Wu',
    lastNameLower: 'wu',
    email: null,
    balance: 10,
    owed: 0,
    description: '',
    sessionCount: 0,
    createdAt: undefined as never,
    ...overrides,
  };
}

function renderPage() {
  return renderWithProviders(<EtransfersPage />, {
    route: '/etransfers',
    preloadedState: {
      club: makeClubState(),
      players: makePlayersState([makePlayer()]),
    },
  });
}

describe('EtransfersPage', () => {
  beforeEach(() => {
    resetFirebaseTestState();
    setCurrentUser({ uid: 'admin-1', displayName: 'Admin', email: 'admin@example.com' });
    jest.mocked(searchEtransferEmails).mockReset();
    jest.mocked(getGmailConnectionStatus).mockReset().mockResolvedValue({ connected: false });
    jest.mocked(startGmailConnection).mockReset().mockResolvedValue({
      authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=example',
    });
    jest.mocked(disconnectGmail).mockReset().mockResolvedValue(undefined);
    const actual = jest.requireActual('../../services/firebase');
    jest.mocked(rejectEtransferImport).mockImplementation(actual.rejectEtransferImport);
    jest.mocked(dismissEtransferImport).mockImplementation(actual.dismissEtransferImport);
  });

  it('shows the connected Gmail inbox separately from the app account and clears it on disconnect', async () => {
    const user = userEvent.setup();
    jest.mocked(getGmailConnectionStatus).mockResolvedValue({
      connected: true, emailAddress: 'club-inbox@example.com',
    });
    renderPage();
    expect(await screen.findByText('club-inbox@example.com')).toBeInTheDocument();
    expect(screen.getByText(/Connected inbox:/)).toBeInTheDocument();
    await user.click(screen.getByText('Manage Gmail connection'));
    await user.click(screen.getByRole('button', { name: 'Disconnect Gmail' }));
    await waitFor(() => expect(screen.queryByText('club-inbox@example.com')).not.toBeInTheDocument());
  });

  it('clears the old inbox when switching clubs', async () => {
    jest.mocked(getGmailConnectionStatus).mockResolvedValueOnce({
      connected: true, emailAddress: 'old-inbox@example.com',
    }).mockResolvedValue({ connected: false });
    const { store } = renderPage();
    await screen.findByText('old-inbox@example.com');
    act(() => { store.dispatch(setCurrentClub('other-club')); });
    await waitFor(() => expect(screen.queryByText('old-inbox@example.com')).not.toBeInTheDocument());
  });

  it('checks connection on mount and explains the browser handoff without importing', async () => {
    jest.mocked(getGmailConnectionStatus).mockResolvedValue({ connected: true });
    renderPage();
    expect(await screen.findByText('Gmail connected.')).toBeInTheDocument();
    expect(screen.getByText(/Ready to scan for e-Transfers/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Connect Gmail' })).not.toBeInTheDocument();
    expect(screen.getByText('Manage Gmail connection').closest('details')).not.toHaveAttribute('open');
    expect(screen.getByRole('button', { name: 'Scan connected Gmail' })).toBeInTheDocument();
    expect(searchEtransferEmails).not.toHaveBeenCalled();
    expect(startGmailConnection).not.toHaveBeenCalled();
  });

  it('provides a normal user-click browser link, then checks on focus without importing', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Connect Gmail' }));
    const link = await screen.findByRole('link', { name: 'Authorize Gmail in browser' });
    expect(screen.queryByRole('button', { name: 'Connect Gmail' })).not.toBeInTheDocument();
    expect(screen.getByText(/Connecting does not scan or import payments/)).toBeInTheDocument();
    expect(link).toHaveAttribute('href', 'https://accounts.google.com/o/oauth2/v2/auth?state=example');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    jest.mocked(getGmailConnectionStatus).mockResolvedValue({ connected: true });
    fireEvent(window, new Event('focus'));
    expect(await screen.findByText('Gmail connected.')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Authorize Gmail in browser' })).not.toBeInTheDocument();
    expect(searchEtransferEmails).not.toHaveBeenCalled();
  });

  it('starts connection once on an explicit search requiring reconnect and never retries/imports on completion', async () => {
    const user = userEvent.setup();
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.mocked(searchEtransferEmails).mockRejectedValue(new GmailConnectionRequiredError());
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Scan connected Gmail' }));
    await screen.findByRole('link', { name: 'Authorize Gmail in browser' });
    expect(startGmailConnection).toHaveBeenCalledTimes(1);
    jest.mocked(getGmailConnectionStatus).mockResolvedValue({ connected: true });
    await user.click(screen.getByText('Manage Gmail connection'));
    await user.click(screen.getByRole('button', { name: 'Check connection' }));
    await screen.findByText('Gmail connected.');
    expect(searchEtransferEmails).toHaveBeenCalledTimes(1);
    expect(getClubDocData('etransferImports', 'msg-1')).toBeUndefined();
    log.mockRestore();
  });

  it('checks on visibility and reports status errors with an explicit retry fallback', async () => {
    const user = userEvent.setup();
    jest.mocked(getGmailConnectionStatus).mockRejectedValue(new Error('Gmail backend unavailable.'));
    renderPage();
    expect(await screen.findByText('Gmail backend unavailable.')).toBeInTheDocument();
    jest.mocked(getGmailConnectionStatus).mockResolvedValue({ connected: false });
    fireEvent(document, new Event('visibilitychange'));
    await waitFor(() => expect(screen.queryByText('Gmail backend unavailable.')).not.toBeInTheDocument());
    jest.mocked(getGmailConnectionStatus).mockResolvedValue({ connected: true });
    await user.click(screen.getByText('Manage Gmail connection'));
    await user.click(screen.getByRole('button', { name: 'Check connection' }));
    await screen.findByText('Gmail connected.');
    expect(searchEtransferEmails).not.toHaveBeenCalled();
  });

  it('disconnects without searching and reports failures clearly', async () => {
    const user = userEvent.setup();
    jest.mocked(getGmailConnectionStatus).mockResolvedValue({ connected: true });
    renderPage();
    await screen.findByText('Gmail connected.');
    await user.click(screen.getByText('Manage Gmail connection'));
    jest.mocked(disconnectGmail).mockRejectedValueOnce(new Error('Disconnect failed.'));
    await user.click(screen.getByRole('button', { name: 'Disconnect Gmail' }));
    await screen.findByText('Disconnect failed.');
    await user.click(screen.getByRole('button', { name: 'Disconnect Gmail' }));
    await screen.findByText('Gmail not connected. Connect or reconnect to authorize access.');
    expect(disconnectGmail).toHaveBeenCalledTimes(2);
    expect(searchEtransferEmails).not.toHaveBeenCalled();
  });

  it.each([true, false])('shows progress and a result when a manual check leaves connected=%s unchanged', async (connected) => {
    const user = userEvent.setup();
    jest.mocked(getGmailConnectionStatus).mockResolvedValue({ connected });
    renderPage();
    await screen.findByText(connected
      ? 'Gmail connected.'
      : 'Gmail not connected. Connect or reconnect to authorize access.');
    await user.click(screen.getByText('Manage Gmail connection'));
    let resolve!: (value: { connected: boolean }) => void;
    jest.mocked(getGmailConnectionStatus).mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    const checks = jest.mocked(getGmailConnectionStatus).mock.calls.length;
    await user.click(screen.getByRole('button', { name: 'Check connection' }));
    const checking = screen.getByRole('button', { name: 'Checking connection…' });
    expect(checking).toBeDisabled();
    expect(checking).toHaveAttribute('aria-busy', 'true');
    await user.click(checking);
    expect(getGmailConnectionStatus).toHaveBeenCalledTimes(checks + 1);
    await act(async () => { resolve({ connected }); });
    expect(await screen.findByText(connected
      ? 'Connection checked: Gmail is connected. You can scan when ready.'
      : 'Connection checked: Gmail is not connected. Finish browser authorization and confirm the club, or start a new connection.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check connection' })).toBeEnabled();
    expect(searchEtransferEmails).not.toHaveBeenCalled();
    expect(startGmailConnection).not.toHaveBeenCalled();
  });

  it('shows manual check errors and clears progress so the user can retry', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('Gmail not connected. Connect or reconnect to authorize access.');
    await user.click(screen.getByText('Manage Gmail connection'));
    jest.mocked(getGmailConnectionStatus).mockRejectedValueOnce(new Error('Status check failed.'));
    await user.click(screen.getByRole('button', { name: 'Check connection' }));
    expect(await screen.findByText('Status check failed.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check connection' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Check connection' }));
    expect(await screen.findByText(/Connection checked: Gmail is not connected/)).toBeInTheDocument();
    expect(screen.queryByText('Status check failed.')).not.toBeInTheDocument();
  });

  it('polls only during an explicit connection attempt and stops after success', async () => {
    const { unmount } = renderPage();
    await screen.findByText('Gmail not connected. Connect or reconnect to authorize access.');
    jest.useFakeTimers();
    try {
      const initialChecks = jest.mocked(getGmailConnectionStatus).mock.calls.length;
      await act(async () => { jest.advanceTimersByTime(6000); });
      expect(getGmailConnectionStatus).toHaveBeenCalledTimes(initialChecks);
      fireEvent.click(screen.getByRole('button', { name: 'Connect Gmail' }));
      await act(async () => {});
      expect(screen.getByRole('link', { name: 'Authorize Gmail in browser' })).toBeInTheDocument();
      await act(async () => { jest.advanceTimersByTime(3000); });
      expect(getGmailConnectionStatus).toHaveBeenCalledTimes(initialChecks + 1);
      jest.mocked(getGmailConnectionStatus).mockResolvedValue({ connected: true });
      await act(async () => { jest.advanceTimersByTime(3000); });
      expect(screen.getByText('Gmail connected.')).toBeInTheDocument();
      const completedChecks = jest.mocked(getGmailConnectionStatus).mock.calls.length;
      await act(async () => { jest.advanceTimersByTime(9000); });
      expect(getGmailConnectionStatus).toHaveBeenCalledTimes(completedChecks);
      expect(searchEtransferEmails).not.toHaveBeenCalled();
    } finally {
      unmount();
      jest.useRealTimers();
    }
  });

  it('cleans up polling and focus listeners on unmount', async () => {
    const { unmount } = renderPage();
    await screen.findByRole('button', { name: 'Connect Gmail' });
    jest.useFakeTimers();
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Connect Gmail' }));
      await act(async () => {});
      expect(screen.getByRole('link', { name: 'Authorize Gmail in browser' })).toBeInTheDocument();
      const checks = jest.mocked(getGmailConnectionStatus).mock.calls.length;
      unmount();
      await act(async () => {
        jest.advanceTimersByTime(9000);
        fireEvent(window, new Event('focus'));
      });
      expect(getGmailConnectionStatus).toHaveBeenCalledTimes(checks);
    } finally {
      jest.useRealTimers();
    }
  });

  it('expires a waiting authorization link after ten minutes and stops polling until a new connection attempt', async () => {
    const { unmount } = renderPage();
    await screen.findByRole('button', { name: 'Connect Gmail' });
    jest.useFakeTimers();
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Connect Gmail' }));
      await act(async () => {});
      expect(screen.getByRole('link', { name: 'Authorize Gmail in browser' })).toBeInTheDocument();
      await act(async () => { jest.advanceTimersByTime(10 * 60 * 1000); });
      expect(screen.getByText('Gmail authorization link expired. Connect Gmail again to get a new link.')).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: 'Authorize Gmail in browser' })).not.toBeInTheDocument();
      const checks = jest.mocked(getGmailConnectionStatus).mock.calls.length;
      await act(async () => { jest.advanceTimersByTime(9000); });
      expect(getGmailConnectionStatus).toHaveBeenCalledTimes(checks);
      fireEvent.click(screen.getByRole('button', { name: 'Connect Gmail' }));
      await act(async () => {});
      expect(screen.getByRole('link', { name: 'Authorize Gmail in browser' })).toBeInTheDocument();
      expect(screen.queryByText('Gmail authorization link expired. Connect Gmail again to get a new link.')).not.toBeInTheDocument();
      expect(searchEtransferEmails).not.toHaveBeenCalled();
    } finally {
      unmount();
      jest.useRealTimers();
    }
  });

  it('stops polling and clears the browser link when changing clubs', async () => {
    const { store, unmount } = renderPage();
    await screen.findByRole('button', { name: 'Connect Gmail' });
    jest.useFakeTimers();
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Connect Gmail' }));
      await act(async () => {});
      expect(screen.getByRole('link', { name: 'Authorize Gmail in browser' })).toBeInTheDocument();
      await act(async () => { store.dispatch(setCurrentClub('other-club')); });
      expect(screen.queryByRole('link', { name: 'Authorize Gmail in browser' })).not.toBeInTheDocument();
      const checks = jest.mocked(getGmailConnectionStatus).mock.calls.length;
      await act(async () => { jest.advanceTimersByTime(9000); });
      expect(getGmailConnectionStatus).toHaveBeenCalledTimes(checks);
      expect(searchEtransferEmails).not.toHaveBeenCalled();
    } finally {
      unmount();
      jest.useRealTimers();
    }
  });

  it('ignores an old status response arriving after disconnect', async () => {
    const user = userEvent.setup();
    let resolve!: (value: { connected: boolean }) => void;
    jest.mocked(getGmailConnectionStatus).mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    renderPage();
    await user.click(await screen.findByText('Manage Gmail connection'));
    await user.click(await screen.findByRole('button', { name: 'Disconnect Gmail' }));
    await screen.findByText('Gmail not connected. Connect or reconnect to authorize access.');
    await act(async () => { resolve({ connected: true }); });
    expect(screen.queryByText('Gmail connected.')).not.toBeInTheDocument();
    expect(searchEtransferEmails).not.toHaveBeenCalled();
  });

  it('does not overlap slow status checks or discard a valid response on repeated focus', async () => {
    let resolve!: (value: { connected: boolean }) => void;
    jest.mocked(getGmailConnectionStatus).mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    renderPage();
    await screen.findByText('Manage Gmail connection');
    fireEvent(window, new Event('focus'));
    fireEvent(document, new Event('visibilitychange'));
    expect(getGmailConnectionStatus).toHaveBeenCalledTimes(1);
    await act(async () => { resolve({ connected: true }); });
    expect(screen.getByText('Gmail connected.')).toBeInTheDocument();
    expect(searchEtransferEmails).not.toHaveBeenCalled();
  });

  it.each(['club', 'uid'])('ignores a stale authorization link after the %s changes', async (scope) => {
    let resolve!: (value: { authorizationUrl: string }) => void;
    jest.mocked(startGmailConnection).mockReturnValue(new Promise((done) => { resolve = done; }));
    const { store } = renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Connect Gmail' }));
    await act(async () => {
      if (scope === 'club') store.dispatch(setCurrentClub('another-club'));
      else setCurrentUser({ uid: 'other-admin', displayName: 'Other', email: 'other@example.com' });
    });
    await act(async () => { resolve({ authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=stale' }); });
    expect(screen.queryByRole('link', { name: 'Authorize Gmail in browser' })).not.toBeInTheDocument();
    expect(searchEtransferEmails).not.toHaveBeenCalled();
  });

  it.each([{ role: 'member' as const }, { currentClubId: null }])('does not check status without admin + club: %j', async (overrides) => {
    renderWithProviders(<EtransfersPage />, { preloadedState: { club: makeClubState(overrides) } });
    await act(async () => {});
    expect(getGmailConnectionStatus).not.toHaveBeenCalled();
    expect(searchEtransferEmails).not.toHaveBeenCalled();
  });

  it('uses the saved custom Gmail query without exposing search-setting editors', async () => {
    const user = userEvent.setup();
    seedClubMetaDoc('test-club', { name: 'Test Club', etransferCustomGmailQuery: 'label:forwarded' });
    jest.mocked(searchEtransferEmails).mockResolvedValue([]);
    renderPage();

    expect(await screen.findByText(/using custom gmail query/i)).toHaveTextContent('search window overridden');
    expect(screen.queryByLabelText('Custom Gmail query (optional)')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Allowed sender addresses')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save query' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save senders' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Edit search defaults' })).toHaveAttribute('href', '/settings');
    expect(screen.getByRole('combobox', { name: 'Search window' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save window' })).not.toBeInTheDocument();
    expect(screen.getByRole('spinbutton', { name: 'Ignore amounts over' })).toHaveValue(20);
    expect(screen.queryByRole('button', { name: 'Save limit' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /scan connected gmail/i }));
    await screen.findByText('No new autodeposit emails found.');
    expect(searchEtransferEmails).toHaveBeenLastCalledWith(
      ['notify@payments.interac.ca'], getDefaultEtransferSearchAfterDate(), 'label:forwarded'
    );
    expect(getClubMetaDocData('test-club')).toMatchObject({ etransferCustomGmailQuery: 'label:forwarded' });
  });

  it('loads and searches with saved allowed senders even when a custom query is active', async () => {
    const user = userEvent.setup();
    seedClubMetaDoc('test-club', {
      name: 'Test Club', etransferSenderAddresses: ['notify@payments.interac.ca', 'forwarder@example.com'],
      etransferCustomGmailQuery: 'label:forwarded',
    });
    jest.mocked(searchEtransferEmails).mockResolvedValue([]);
    renderPage();
    expect(await screen.findByText(/using custom gmail query/i)).toHaveTextContent('Allowed senders: notify@payments.interac.ca, forwarder@example.com');
    await user.click(screen.getByRole('button', { name: /scan connected gmail/i }));
    await screen.findByText('No new autodeposit emails found.');
    expect(searchEtransferEmails).toHaveBeenLastCalledWith(
      ['notify@payments.interac.ca', 'forwarder@example.com'], getDefaultEtransferSearchAfterDate(), 'label:forwarded'
    );
  });

  it('uses a saved legacy sender without exposing an editor or widening the search', async () => {
    const user = userEvent.setup();
    seedClubMetaDoc('test-club', { name: 'Test Club', etransferSenderAddress: 'bank@example.com' });
    jest.mocked(searchEtransferEmails).mockResolvedValue([]);
    renderPage();
    expect(await screen.findByText(/searching e-transfers from/i)).toHaveTextContent('bank@example.com');
    expect(screen.queryByLabelText('Allowed sender addresses')).not.toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Search window' })).toBeEnabled();
    expect(getClubMetaDocData('test-club')).not.toHaveProperty('etransferSenderAddresses');
    await user.click(screen.getByRole('button', { name: /scan connected gmail/i }));
    await screen.findByText('No new autodeposit emails found.');
    expect(searchEtransferEmails).toHaveBeenLastCalledWith(['bank@example.com'], getDefaultEtransferSearchAfterDate(), '');
  });

  it('disables searching when the saved sender list is invalid', async () => {
    seedClubMetaDoc('test-club', {
      name: 'Test Club', etransferSenderAddresses: [], etransferCustomGmailQuery: 'label:forwarded',
    });
    renderPage();
    expect(await screen.findByText(/Enter at least one valid allowed sender/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /scan connected gmail/i })).toBeDisabled();
    expect(searchEtransferEmails).not.toHaveBeenCalled();
    expect(screen.getByRole('link', { name: 'Edit search defaults' })).toHaveAttribute('href', '/settings');
  });

  it('finds new e-Transfer emails via search, matches by name, and lists them for review', async () => {
    const user = userEvent.setup();
    seedClubDoc('players', 'p1', makePlayer());
    jest.mocked(searchEtransferEmails).mockResolvedValue([
      {
        gmailMessageId: 'msg-1',
        gmailThreadId: 'thread-1',
        subject: "Interac e-Transfer: You've received $15.00 from CAI FANG WU and it has been automatically deposited.",
        senderName: 'CAI FANG WU',
        senderEmail: 'caifang1966@gmail.com',
        amount: 15,
        memo: 'cash for shoppers',
        referenceNumber: 'C1AYd8eJYUcY',
        emailDate: new Date('2026-08-26T14:47:00.000Z'),
      },
    ]);

    renderPage();
    expect(await screen.findByText('Nothing to review — search Gmail to find new e-Transfers.')).toBeInTheDocument();
    const defaultSearchDate = getDefaultEtransferSearchAfterDate();
    expect(screen.getByRole('combobox', { name: 'Search window' })).toHaveValue('7');
    expect(screen.queryByLabelText('Search emails after')).not.toBeInTheDocument();
    expect(screen.getByRole('spinbutton', { name: 'Ignore amounts over' })).toHaveValue(20);
    expect(screen.getByRole('checkbox', { name: 'Auto-settle exact amounts' })).toBeChecked();
    await user.click(screen.getByRole('button', { name: 'Explain auto-settle exact amounts' }));
    expect(screen.getByText(/Turn this off to send every new payment to review/i)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /scan connected gmail/i }));

    expect(searchEtransferEmails).toHaveBeenCalledWith(['notify@payments.interac.ca'], defaultSearchDate, '');
    expect(await screen.findByText('CAI FANG WU')).toBeInTheDocument();
    expect(screen.getByText('cash for shoppers')).toBeInTheDocument();
    expect(await screen.findByText(/found 1 email\(s\) — 1 new/i)).toBeInTheDocument();
    // Single-candidate name lookup ("Cai" matches the seeded player "Cai Wu") pre-selects the player.
    expect(screen.getByRole('combobox', { name: '' })).toHaveValue('p1');
  });

  it('keeps forwarded name-only exact debt pending, then reuses the name confirmed in batch approval', async () => {
    const user = userEvent.setup();
    seedClubDoc('players', 'p1', makePlayer({ balance: 0, owed: 15 }));
    seedClubDoc('sessions', 'unpaid', {
      date: ts('2026-08-01'),
      players: [{
        id: 'p1', percentage: 100, cost: 15, paid: false, paidVia: null,
        comped: false, highlighted: false,
      }],
    });
    const parsed = parseEtransferMessage({
      id: 'forwarded', threadId: 'thread-forwarded',
      payload: { headers: [
        { name: 'Subject', value: "Fwd: Interac e-Transfer: You've received $15.00 from BANK PAYER NAME and it has been automatically deposited." },
        { name: 'From', value: 'Treasurer <forwarder@example.com>' },
        { name: 'Reply-To', value: 'forwarder@example.com' },
      ] },
    })!;
    jest.mocked(searchEtransferEmails).mockResolvedValue([parsed]);
    renderPage();
    await screen.findByText('Nothing to review — search Gmail to find new e-Transfers.');
    await user.click(screen.getByRole('button', { name: /scan connected gmail/i }));

    const row = (await screen.findByText('BANK PAYER NAME')).closest('tr') as HTMLElement;
    expect(getClubDocData('etransferImports', 'forwarded')).toMatchObject({
      senderEmail: null, status: 'pending', matchedPlayerId: null, matchSource: null,
    });
    expect(getClubDocData('players', 'p1')).toMatchObject({ balance: 0, owed: 15 });
    expect(getClubDocData('sessions', 'unpaid')?.players).toEqual([
      expect.objectContaining({ paid: false }),
    ]);
    await user.selectOptions(within(row).getByRole('combobox'), 'p1');
    const remember = within(row).getByRole('checkbox', {
      name: 'Remember "BANK PAYER NAME" → this player for future imports',
    });
    expect(remember).toBeChecked();
    expect(getClubDocData('etransferSenderMappings', 'name:bank payer name')).toBeUndefined();
    await user.click(screen.getByRole('button', { name: 'Review batch (1)' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Approve batch (1)' }));

    await waitFor(() => expect(getClubDocData('etransferImports', 'forwarded')).toMatchObject({
      status: 'applied', matchedPlayerId: 'p1', applicationMethod: 'manual',
    }));
    expect(getClubDocData('etransferSenderMappings', 'name:bank payer name')).toMatchObject({
      senderName: 'BANK PAYER NAME', senderEmail: null, playerId: 'p1',
    });
    expect(getClubDocData('etransferSenderMappings', 'forwarder@example.com')).toBeUndefined();
    expect(getClubDocData('players', 'p1')).toMatchObject({ balance: 0, owed: 0 });

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    jest.mocked(searchEtransferEmails).mockResolvedValue([{
      ...parsed, gmailMessageId: 'forwarded-next', gmailThreadId: 'thread-forwarded-next',
    }]);
    await user.click(screen.getByRole('button', { name: /scan connected gmail/i }));
    await waitFor(() => expect(getClubDocData('etransferImports', 'forwarded-next')).toMatchObject({
      senderEmail: null, status: 'pending', matchedPlayerId: 'p1', matchSource: 'mapping',
    }));
    expect(getClubDocData('players', 'p1')).toMatchObject({ balance: 0, owed: 0 });
  });

  it('shows newly fetched exact-debt payments in a separate auto-settled list', async () => {
    const user = userEvent.setup();
    seedClubDoc('players', 'p1', makePlayer({ balance: 0, owed: 20 }));
    seedClubDoc('sessions', 'oldest', {
      date: ts('2026-08-01T12:00:00'),
      players: [{
        id: 'p1', percentage: 100, cost: 10, paid: false, paidVia: null,
        comped: false, highlighted: false,
      }],
    });
    seedClubDoc('sessions', 'newer', {
      date: ts('2026-08-08T12:00:00'),
      players: [{
        id: 'p1', percentage: 100, cost: 10, paid: false, paidVia: null,
        comped: false, highlighted: false,
      }],
    });
    jest.mocked(searchEtransferEmails).mockResolvedValue([{
      gmailMessageId: 'msg-exact',
      gmailThreadId: 'thread-exact',
      subject: 'Exact payment received',
      senderName: 'CAI FANG WU',
      senderEmail: 'caifang1966@gmail.com',
      amount: 20,
      memo: null,
      referenceNumber: 'EXACT20',
      emailDate: new Date('2026-08-26T14:47:00.000Z'),
    }]);

    renderPage();
    await screen.findByText('Nothing to review — search Gmail to find new e-Transfers.');
    await user.click(screen.getByRole('button', { name: /scan connected gmail/i }));

    expect(await screen.findByText(/1 exact payment automatically settled/i)).toBeInTheDocument();
    const autoSettledCard = screen.getByText('Auto-settled exact payments (1)').closest('.card') as HTMLElement;
    expect(within(autoSettledCard).getByText('CAI FANG WU')).toBeInTheDocument();
    expect(within(autoSettledCard).getByText('$20.00')).toBeInTheDocument();
    expect(within(autoSettledCard).getByText('2')).toBeInTheDocument();
    expect(within(autoSettledCard).getByRole('button', { name: 'Undo' })).toBeInTheDocument();
    expect(screen.getByText('No manually reviewed imports yet.')).toBeInTheDocument();
    expect(getClubDocData('etransferImports', 'msg-exact')).toMatchObject({
      status: 'applied',
      applicationMethod: 'auto-exact-owed',
    });
    expect(getClubDocData('players', 'p1')).toMatchObject({ balance: 0, owed: 0 });
  });

  it('keeps an exact payment pending when auto-settlement is disabled by default in settings', async () => {
    const user = userEvent.setup();
    seedClubMetaDoc('test-club', {
      name: 'Test Club',
      etransferAutoSettleExactAmounts: false,
    });
    seedClubDoc('players', 'p1', makePlayer({ balance: 0, owed: 20 }));
    seedClubDoc('sessions', 'unpaid', {
      date: ts('2026-08-01T12:00:00'),
      players: [{
        id: 'p1', percentage: 100, cost: 20, paid: false, paidVia: null,
        comped: false, highlighted: false,
      }],
    });
    jest.mocked(searchEtransferEmails).mockResolvedValue([{
      gmailMessageId: 'msg-exact-pending',
      gmailThreadId: 'thread-exact-pending',
      subject: 'Exact payment received',
      senderName: 'CAI FANG WU',
      senderEmail: 'caifang1966@gmail.com',
      amount: 20,
      memo: null,
      referenceNumber: 'EXACT20PENDING',
      emailDate: new Date('2026-08-26T14:47:00.000Z'),
    }]);

    renderPage();
    await screen.findByText('Nothing to review — search Gmail to find new e-Transfers.');
    expect(screen.getByRole('checkbox', { name: 'Auto-settle exact amounts' })).not.toBeChecked();
    await user.click(screen.getByRole('button', { name: /scan connected gmail/i }));

    expect(await screen.findByText(/1 new, added below for review/i)).toBeInTheDocument();
    expect(getClubDocData('etransferImports', 'msg-exact-pending')).toMatchObject({
      status: 'pending',
      matchedPlayerId: 'p1',
    });
    expect(getClubDocData('sessions', 'unpaid')?.players).toEqual([
      expect.objectContaining({ paid: false, paidVia: null }),
    ]);
    expect(getClubDocData('players', 'p1')).toMatchObject({ balance: 0, owed: 20 });
  });

  it('ignores an e-Transfer above the ignore-above amount entirely, instead of adding it for review or auto-settling it', async () => {
    const user = userEvent.setup();
    seedClubDoc('players', 'p1', makePlayer({ balance: 0, owed: 30 }));
    seedClubDoc('sessions', 'oldest', {
      date: ts('2026-08-01T12:00:00'),
      players: [{
        id: 'p1', percentage: 100, cost: 30, paid: false, paidVia: null,
        comped: false, highlighted: false,
      }],
    });
    jest.mocked(searchEtransferEmails).mockResolvedValue([{
      gmailMessageId: 'msg-over-limit',
      gmailThreadId: 'thread-over-limit',
      subject: 'Exact payment received',
      senderName: 'CAI FANG WU',
      senderEmail: 'caifang1966@gmail.com',
      amount: 30,
      memo: null,
      referenceNumber: 'EXACT30',
      emailDate: new Date('2026-08-26T14:47:00.000Z'),
    }]);

    renderPage();
    await screen.findByText('Nothing to review — search Gmail to find new e-Transfers.');
    await user.click(screen.getByRole('button', { name: /scan connected gmail/i }));

    // $30 exactly matches owed, but exceeds the default $20 ignore-above
    // amount, so it's never picked up at all — not added for review, and
    // definitely not auto-settled.
    expect(await screen.findByText(/all ignored \(over \$20\.00\)/i)).toBeInTheDocument();
    expect(screen.getByText('Nothing to review — search Gmail to find new e-Transfers.')).toBeInTheDocument();
    expect(screen.getByText('Auto-settled exact payments (0)')).toBeInTheDocument();
    expect(getClubDocData('etransferImports', 'msg-over-limit')).toBeUndefined();
    expect(getClubDocData('players', 'p1')).toMatchObject({ balance: 0, owed: 30 });
  });

  it('uses an unsaved transfer-limit override for the current visit', async () => {
    const user = userEvent.setup();
    seedClubMetaDoc('test-club', { name: 'Test Club', etransferIgnoreAboveAmount: 20 });
    seedClubDoc('players', 'p1', makePlayer({ balance: 0, owed: 30 }));
    seedClubDoc('sessions', 'oldest', {
      date: ts('2026-08-01T12:00:00'),
      players: [{
        id: 'p1', percentage: 100, cost: 30, paid: false, paidVia: null,
        comped: false, highlighted: false,
      }],
    });
    jest.mocked(searchEtransferEmails).mockResolvedValue([{
      gmailMessageId: 'msg-raised-limit',
      gmailThreadId: 'thread-raised-limit',
      subject: 'Exact payment received',
      senderName: 'CAI FANG WU',
      senderEmail: 'caifang1966@gmail.com',
      amount: 30,
      memo: null,
      referenceNumber: 'EXACT30',
      emailDate: new Date('2026-08-26T14:47:00.000Z'),
    }]);

    renderPage();
    await screen.findByText('Nothing to review — search Gmail to find new e-Transfers.');
    const limitInput = screen.getByRole('spinbutton', { name: 'Ignore amounts over' });
    await user.clear(limitInput);
    await user.type(limitInput, '50');
    expect(screen.queryByRole('button', { name: 'Save limit' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /scan connected gmail/i }));

    expect(await screen.findByText(/1 exact payment automatically settled/i)).toBeInTheDocument();
    expect(getClubDocData('etransferImports', 'msg-raised-limit')).toMatchObject({ status: 'applied' });
    expect(getClubDocData('players', 'p1')).toMatchObject({ balance: 0, owed: 0 });
    expect(getClubMetaDocData('test-club')).toMatchObject({ etransferIgnoreAboveAmount: 20 });
    expect(limitInput).toHaveValue(50);
  });

  it('initializes the search window from settings without saving visit overrides', async () => {
    const user = userEvent.setup();
    seedClubMetaDoc('test-club', { name: 'Test Club', etransferSearchWindowDays: 30 });
    jest.mocked(searchEtransferEmails).mockResolvedValue([]);

    renderPage();
    await screen.findByText('Nothing to review — search Gmail to find new e-Transfers.');
    const windowSelect = screen.getByRole('combobox', { name: 'Search window' });
    expect(windowSelect).toHaveValue('30');
    await user.selectOptions(windowSelect, '14');
    expect(screen.queryByRole('button', { name: 'Save window' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /scan connected gmail/i }));
    expect(searchEtransferEmails).toHaveBeenLastCalledWith(
      ['notify@payments.interac.ca'],
      resolveEtransferSearchAfterDate({ etransferSearchWindowDays: 14 }),
      ''
    );
    expect(getClubMetaDocData('test-club')).toMatchObject({ etransferSearchWindowDays: 30 });
    expect(windowSelect).toHaveValue('14');
  });

  it('allows a visit-only override of a saved legacy custom search date', async () => {
    const user = userEvent.setup();
    seedClubMetaDoc('test-club', {
      name: 'Test Club',
      etransferSearchAfterDate: '2026-09-01',
    });
    jest.mocked(searchEtransferEmails).mockResolvedValue([]);

    renderPage();
    await screen.findByText('Nothing to review — search Gmail to find new e-Transfers.');
    expect(screen.getByRole('combobox', { name: 'Search window' })).toHaveValue('custom');
    const dateInput = screen.getByLabelText('Search emails after');
    expect(dateInput).toHaveValue('2026-09-01');
    await user.clear(dateInput);
    await user.type(dateInput, '2026-09-02');
    await user.click(screen.getByRole('button', { name: /scan connected gmail/i }));
    expect(searchEtransferEmails).toHaveBeenLastCalledWith(
      ['notify@payments.interac.ca'], '2026-09-02', ''
    );
    expect(getClubMetaDocData('test-club')).toMatchObject({ etransferSearchAfterDate: '2026-09-01' });
  });

  it('approves a pending import: credits the player balance and moves it to history', async () => {
    const user = userEvent.setup();
    seedClubDoc('players', 'p1', makePlayer());
    seedClubDoc('etransferImports', 'msg-1', {
      gmailMessageId: 'msg-1',
      gmailThreadId: 'thread-1',
      subject: 'subject',
      senderName: 'CAI FANG WU',
      senderEmail: 'caifang1966@gmail.com',
      amount: 200,
      memo: 'cash for shoppers',
      referenceNumber: 'C1AYd8eJYUcY',
      emailDate: ts('2026-08-26'),
      status: 'pending',
      matchedPlayerId: 'p1',
      matchSource: 'name-lookup',
      createdAt: ts('2026-08-26'),
    });

    renderPage();
    expect(await screen.findByText('CAI FANG WU')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /approve/i }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Approve batch (1)' }));

    await waitFor(() => expect(getClubDocData('players', 'p1')).toMatchObject({ balance: 210 }));
    expect(await screen.findByText('Nothing to review — search Gmail to find new e-Transfers.')).toBeInTheDocument();

    const historyCard = screen.getByText('Manually reviewed').closest('.card') as HTMLElement;
    expect(within(historyCard).getByText('Applied')).toBeInTheDocument();
    expect(within(historyCard).getByRole('button', { name: /undo/i })).toBeInTheDocument();
  });

  it('previews and approves selected imports as a batch with oldest-first balance settlement', async () => {
    const user = userEvent.setup();
    seedClubDoc('players', 'p1', makePlayer({ balance: 0, owed: 30 }));
    seedClubDoc('etransferImports', 'msg-1', {
      gmailMessageId: 'msg-1',
      senderName: 'CAI FANG WU',
      senderEmail: 'sender@example.com',
      amount: 25,
      emailDate: ts('2026-08-26'),
      status: 'pending',
      matchedPlayerId: 'p1',
      matchSource: 'name-lookup',
    });
    seedClubDoc('sessions', 'oldest', {
      date: ts('2026-08-01T12:00:00'),
      players: [{
        id: 'p1', percentage: 100, cost: 10, paid: false, paidVia: null,
        comped: false, highlighted: false,
      }],
    });
    seedClubDoc('sessions', 'newer', {
      date: ts('2026-08-08T12:00:00'),
      players: [{
        id: 'p1', percentage: 100, cost: 20, paid: false, paidVia: null,
        comped: false, highlighted: false,
      }],
    });

    renderPage();
    await screen.findByText('CAI FANG WU');
    await user.click(screen.getByRole('button', { name: 'Review batch (1)' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Aug 1, 2026')).toBeInTheDocument();
    expect(within(dialog).queryByText('Aug 8, 2026')).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Approve batch (1)' }));

    await waitFor(() => expect(getClubDocData('players', 'p1')).toMatchObject({
      balance: 15,
      owed: 20,
    }));
    expect(getClubDocData('sessions', 'oldest')?.players).toEqual([
      expect.objectContaining({ paid: true, paidVia: 'balance' }),
    ]);
    expect(getClubDocData('sessions', 'newer')?.players).toEqual([
      expect.objectContaining({ paid: false, paidVia: null }),
    ]);
  });

  it('groups a multi-import batch approval into one expandable history entry', async () => {
    const user = userEvent.setup();
    seedClubDoc('players', 'p1', makePlayer({ balance: 0, owed: 0 }));
    seedClubDoc('etransferImports', 'msg-1', {
      gmailMessageId: 'msg-1',
      senderName: 'CAI FANG WU',
      senderEmail: 'sender1@example.com',
      amount: 5,
      emailDate: ts('2026-08-20'),
      status: 'pending',
      matchedPlayerId: 'p1',
      matchSource: 'name-lookup',
    });
    seedClubDoc('etransferImports', 'msg-2', {
      gmailMessageId: 'msg-2',
      senderName: 'PAT SMITH',
      senderEmail: 'sender2@example.com',
      amount: 3,
      emailDate: ts('2026-08-21'),
      status: 'pending',
      matchedPlayerId: 'p1',
      matchSource: 'name-lookup',
    });

    renderPage();
    await screen.findByText('CAI FANG WU');
    await screen.findByText('PAT SMITH');
    await user.click(screen.getByRole('button', { name: 'Review batch (2)' }));

    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Approve batch (2)' }));

    await waitFor(() => expect(getClubDocData('players', 'p1')).toMatchObject({ balance: 8 }));

    const historyCard = screen.getByText('Manually reviewed').closest('.card') as HTMLElement;
    // Collapsed: one summary row for the batch, not two individual rows.
    expect(within(historyCard).queryByText('CAI FANG WU')).not.toBeInTheDocument();
    expect(within(historyCard).queryByText('PAT SMITH')).not.toBeInTheDocument();
    const expandButton = within(historyCard).getByRole('button', { name: /2 e-transfers/ });
    expect(within(historyCard).getByText('$8.00')).toBeInTheDocument();

    await user.click(expandButton);

    expect(within(historyCard).getByText('CAI FANG WU')).toBeInTheDocument();
    expect(within(historyCard).getByText('PAT SMITH')).toBeInTheDocument();
    expect(within(historyCard).getAllByRole('button', { name: 'Undo' })).toHaveLength(2);
  });

  it('does not skip an older, larger unpaid session to settle a smaller newer one, and explains why in the preview', async () => {
    const user = userEvent.setup();
    seedClubDoc('players', 'p1', makePlayer({ balance: 0, owed: 13.04 }));
    seedClubDoc('etransferImports', 'msg-1', {
      gmailMessageId: 'msg-1',
      senderName: 'CAI FANG WU',
      senderEmail: 'sender@example.com',
      amount: 0.01,
      emailDate: ts('2026-08-26'),
      status: 'pending',
      matchedPlayerId: 'p1',
      matchSource: 'name-lookup',
    });
    seedClubDoc('sessions', 'older-big', {
      date: ts('2026-08-19T12:00:00'),
      players: [{
        id: 'p1', percentage: 100, cost: 13.03, paid: false, paidVia: null,
        comped: false, highlighted: false,
      }],
    });
    seedClubDoc('sessions', 'newer-small', {
      date: ts('2026-08-21T12:00:00'),
      players: [{
        id: 'p1', percentage: 100, cost: 0.01, paid: false, paidVia: null,
        comped: false, highlighted: false,
      }],
    });

    renderPage();
    await screen.findByText('CAI FANG WU');
    await user.click(screen.getByRole('button', { name: 'Review batch (1)' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/No owed session is fully covered/)).toBeInTheDocument();
    expect(within(dialog).getByText(/oldest remaining unpaid session/)).toBeInTheDocument();
    expect(within(dialog).getByText(/\$13\.03 on Aug 19, 2026/)).toBeInTheDocument();
  });

  it('dismisses a pending import (X) without a permanent decision, and it can be re-found by a later search', async () => {
    const user = userEvent.setup();
    const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(true);
    seedClubDoc('players', 'p1', makePlayer());
    seedClubDoc('etransferImports', 'msg-1', {
      gmailMessageId: 'msg-1',
      senderName: 'CAI FANG WU',
      amount: 200,
      emailDate: ts('2026-08-26'),
      status: 'pending',
      matchedPlayerId: 'p1',
      matchSource: 'name-lookup',
    });

    renderPage();
    expect(await screen.findByText('CAI FANG WU')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Ignore CAI FANG WU for now' }));

    await waitFor(() => expect(getClubDocData('etransferImports', 'msg-1')).toBeUndefined());
    expect(screen.getByText('Nothing to review — search Gmail to find new e-Transfers.')).toBeInTheDocument();
    // Not recorded in history either — it's gone entirely, not a permanent decision.
    expect(screen.queryByText('CAI FANG WU')).not.toBeInTheDocument();

    // A later Gmail search re-finds and re-adds the same message for review.
    jest.mocked(searchEtransferEmails).mockResolvedValue([{
      gmailMessageId: 'msg-1',
      gmailThreadId: 'thread-1',
      subject: 'subject',
      senderName: 'CAI FANG WU',
      senderEmail: null,
      amount: 15,
      memo: null,
      referenceNumber: null,
      emailDate: new Date('2026-08-26T14:47:00.000Z'),
    }]);
    await user.click(screen.getByRole('button', { name: /scan connected gmail/i }));
    expect(await screen.findByText('CAI FANG WU')).toBeInTheDocument();

    confirmSpy.mockRestore();
  });

  it('tracks dismiss in-flight state per-row, so one row finishing does not re-enable another still in flight', async () => {
    const user = userEvent.setup();
    const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(true);
    seedClubDoc('players', 'p1', makePlayer());
    seedClubDoc('etransferImports', 'msg-1', {
      gmailMessageId: 'msg-1', senderName: 'Row A', amount: 100,
      emailDate: ts('2026-08-26'), status: 'pending', matchedPlayerId: 'p1', matchSource: 'name-lookup',
    });
    seedClubDoc('etransferImports', 'msg-2', {
      gmailMessageId: 'msg-2', senderName: 'Row B', amount: 150,
      emailDate: ts('2026-08-27'), status: 'pending', matchedPlayerId: 'p1', matchSource: 'name-lookup',
    });

    let resolveA: () => void = () => {};
    let resolveB: () => void = () => {};
    jest.mocked(dismissEtransferImport).mockImplementation((importId: string) => {
      if (importId === 'msg-1') return new Promise((resolve) => { resolveA = resolve; });
      return new Promise((resolve) => { resolveB = resolve; });
    });

    renderPage();
    expect(await screen.findByText('Row A')).toBeInTheDocument();
    expect(await screen.findByText('Row B')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Ignore Row A for now' }));
    await user.click(screen.getByRole('button', { name: 'Ignore Row B for now' }));

    expect(screen.getByRole('button', { name: 'Ignore Row A for now' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Ignore Row B for now' })).toBeDisabled();

    // Row A finishes first — row B, still in flight, must stay disabled.
    resolveA();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Ignore Row A for now' })).not.toBeDisabled()
    );
    expect(screen.getByRole('button', { name: 'Ignore Row B for now' })).toBeDisabled();

    resolveB();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Ignore Row B for now' })).not.toBeDisabled()
    );

    confirmSpy.mockRestore();
  });

  it('undoes an applied import and reverses the balance', async () => {
    const user = userEvent.setup();
    seedClubDoc('players', 'p1', makePlayer({ balance: 210 })); // already includes the +200 credit
    seedClubDoc('etransferImports', 'msg-1', {
      gmailMessageId: 'msg-1',
      senderName: 'CAI FANG WU',
      amount: 200,
      appliedAmount: 200,
      emailDate: ts('2026-08-26'),
      status: 'applied',
      matchedPlayerId: 'p1',
      balanceLedgerEntryId: 'entry-1',
    });

    renderPage();
    expect(await screen.findByRole('button', { name: /undo/i })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /undo/i }));
    const dialog = screen.getByRole('dialog');
    await user.type(within(dialog).getByLabelText(/reason for undoing this/i), 'wrong match');
    await user.click(within(dialog).getByRole('button', { name: 'Undo' }));

    await waitFor(() => expect(getClubDocData('etransferImports', 'msg-1')).toMatchObject({ status: 'pending' }));
    expect(getClubDocData('players', 'p1')).toMatchObject({ balance: 10 });
  });

  it('rejects a pending import and shows Rejected in history', async () => {
    const user = userEvent.setup();
    seedClubDoc('players', 'p1', makePlayer());
    seedClubDoc('etransferImports', 'msg-1', {
      gmailMessageId: 'msg-1',
      senderName: 'CAI FANG WU',
      amount: 200,
      emailDate: ts('2026-08-26'),
      status: 'pending',
      matchedPlayerId: 'p1',
      matchSource: 'name-lookup',
    });

    renderPage();
    expect(await screen.findByText('CAI FANG WU')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /reject/i }));
    const dialog = screen.getByRole('dialog');
    await user.type(within(dialog).getByLabelText(/reason/i), 'not a club payment');
    await user.click(within(dialog).getByRole('button', { name: 'Reject' }));

    await waitFor(() => expect(getClubDocData('etransferImports', 'msg-1')).toMatchObject({ status: 'rejected' }));
    // No balance change for a rejected import.
    expect(getClubDocData('players', 'p1')).toMatchObject({ balance: 10 });

    const historyCard = screen.getByText('Manually reviewed').closest('.card') as HTMLElement;
    expect(within(historyCard).getByText('Rejected')).toBeInTheDocument();
    expect(within(historyCard).getByText('not a club payment')).toBeInTheDocument();
  });

  it('fills the reject reason with the "Not badminton" quick button', async () => {
    const user = userEvent.setup();
    seedClubDoc('players', 'p1', makePlayer());
    seedClubDoc('etransferImports', 'msg-1', {
      gmailMessageId: 'msg-1',
      senderName: 'CAI FANG WU',
      amount: 200,
      emailDate: ts('2026-08-26'),
      status: 'pending',
      matchedPlayerId: 'p1',
      matchSource: 'name-lookup',
    });

    renderPage();
    expect(await screen.findByText('CAI FANG WU')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /reject/i }));
    const dialog = screen.getByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Not badminton' }));
    expect(within(dialog).getByLabelText(/reason/i)).toHaveValue('Not badminton');

    await user.click(within(dialog).getByRole('button', { name: 'Reject' }));

    await waitFor(() => expect(getClubDocData('etransferImports', 'msg-1')).toMatchObject({
      status: 'rejected',
      rejectionReason: 'Not badminton',
    }));
  });

  it('undoes a rejected import and returns it to review', async () => {
    const user = userEvent.setup();
    seedClubDoc('players', 'p1', makePlayer());
    seedClubDoc('etransferImports', 'msg-1', {
      gmailMessageId: 'msg-1',
      senderName: 'CAI FANG WU',
      amount: 200,
      emailDate: ts('2026-08-26'),
      status: 'rejected',
      matchedPlayerId: 'p1',
      rejectionReason: 'not a club payment',
    });

    renderPage();
    const historyCard = (await screen.findByText('Manually reviewed')).closest('.card') as HTMLElement;
    await user.click(within(historyCard).getByRole('button', { name: 'Undo' }));
    const dialog = screen.getByRole('dialog');
    await user.type(within(dialog).getByLabelText(/reason for undoing this/i), 'review again');
    await user.click(within(dialog).getByRole('button', { name: 'Undo' }));

    await waitFor(() => expect(getClubDocData('etransferImports', 'msg-1')).toMatchObject({ status: 'pending' }));
    expect(getClubDocData('players', 'p1')).toMatchObject({ balance: 10 });
    expect(await screen.findByText('CAI FANG WU')).toBeInTheDocument();
  });

  it('shows saved sender mappings and lets an admin re-map the player or remove the mapping', async () => {
    const user = userEvent.setup();
    seedClubDoc('players', 'p1', makePlayer());
    seedClubDoc('players', 'p2', makePlayer({ id: 'p2', firstName: 'Jordan', firstNameLower: 'jordan', lastName: 'Lee', lastNameLower: 'lee' }));
    seedClubDoc('etransferSenderMappings', 'caifang1966@gmail.com', {
      senderName: 'CAI FANG WU',
      senderEmail: 'caifang1966@gmail.com',
      playerId: 'p1',
      updatedAt: ts('2026-08-01'),
    });

    const { store } = renderWithProviders(<EtransfersPage />, {
      route: '/etransfers',
      preloadedState: {
        club: makeClubState(),
        players: makePlayersState([makePlayer(), makePlayer({ id: 'p2', firstName: 'Jordan', firstNameLower: 'jordan', lastName: 'Lee', lastNameLower: 'lee' })]),
      },
    });
    void store;

    const mappingsCard = (await screen.findByText('Saved sender mappings')).closest('.card') as HTMLElement;
    expect(within(mappingsCard).getByText('CAI FANG WU')).toBeInTheDocument();
    expect(within(mappingsCard).getByText('caifang1966@gmail.com')).toBeInTheDocument();

    const playerSelect = within(mappingsCard).getByRole('combobox');
    await user.selectOptions(playerSelect, 'p2');

    await waitFor(() =>
      expect(getClubDocData('etransferSenderMappings', 'caifang1966@gmail.com')).toMatchObject({ playerId: 'p2' })
    );

    await user.click(within(mappingsCard).getByRole('button', { name: /remove/i }));

    await waitFor(() => expect(within(mappingsCard).queryByText('CAI FANG WU')).not.toBeInTheDocument());
    expect(getClubDocData('etransferSenderMappings', 'caifang1966@gmail.com')).toBeUndefined();
  });

  it('checks "select all" once every matchable row is selected, even when another row has no matched player', async () => {
    seedClubDoc('players', 'p1', makePlayer());
    seedClubDoc('etransferImports', 'msg-1', {
      gmailMessageId: 'msg-1',
      senderName: 'CAI FANG WU',
      amount: 10,
      emailDate: ts('2026-08-20'),
      status: 'pending',
      matchedPlayerId: 'p1',
      matchSource: 'name-lookup',
    });
    seedClubDoc('etransferImports', 'msg-2', {
      gmailMessageId: 'msg-2',
      senderName: 'UNKNOWN SENDER',
      amount: 5,
      emailDate: ts('2026-08-21'),
      status: 'pending',
      matchedPlayerId: null,
      matchSource: null,
    });

    renderPage();
    await screen.findByText('CAI FANG WU');
    await screen.findByText('UNKNOWN SENDER');

    // The only matchable row is already selected by default, but the unmatched
    // row can never be selected, so "select all" should already read as fully
    // checked instead of comparing against the total (unreachable) row count.
    expect(screen.getByRole('checkbox', { name: 'Select all matched imports' })).toBeChecked();
  });

  it('defaults to saving the corrected mapping when an admin changes a remembered match to a different player', async () => {
    const user = userEvent.setup();
    seedClubDoc('players', 'p1', makePlayer());
    seedClubDoc('players', 'p2', makePlayer({ id: 'p2', firstName: 'Jordan', firstNameLower: 'jordan', lastName: 'Lee', lastNameLower: 'lee' }));
    seedClubDoc('etransferSenderMappings', 'caifang1966@gmail.com', {
      senderName: 'CAI FANG WU',
      senderEmail: 'caifang1966@gmail.com',
      playerId: 'p1',
      updatedAt: ts('2026-08-01'),
    });
    seedClubDoc('etransferImports', 'msg-1', {
      gmailMessageId: 'msg-1',
      senderName: 'CAI FANG WU',
      senderEmail: 'caifang1966@gmail.com',
      amount: 10,
      emailDate: ts('2026-08-20'),
      status: 'pending',
      matchedPlayerId: 'p1',
      matchSource: 'mapping',
    });

    renderWithProviders(<EtransfersPage />, {
      route: '/etransfers',
      preloadedState: {
        club: makeClubState(),
        players: makePlayersState([
          makePlayer(),
          makePlayer({ id: 'p2', firstName: 'Jordan', firstNameLower: 'jordan', lastName: 'Lee', lastNameLower: 'lee' }),
        ]),
      },
    });

    const rememberCheckbox = await screen.findByRole(
      'checkbox',
      { name: 'Remember "CAI FANG WU" → this player for future imports' }
    );
    expect(rememberCheckbox).not.toBeChecked();

    const pendingCard = screen.getByText(/Pending review/).closest('.card') as HTMLElement;
    const playerSelect = within(pendingCard).getByDisplayValue('Cai Wu');
    await user.selectOptions(playerSelect, 'p2');

    expect(rememberCheckbox).toBeChecked();
  });

  it('does not let the Reject dialog be dismissed while a rejection is still in flight, so a later reopen is not clobbered', async () => {
    const user = userEvent.setup();
    seedClubDoc('players', 'p1', makePlayer());
    seedClubDoc('etransferImports', 'msg-1', {
      gmailMessageId: 'msg-1',
      senderName: 'CAI FANG WU',
      amount: 10,
      emailDate: ts('2026-08-20'),
      status: 'pending',
      matchedPlayerId: 'p1',
      matchSource: 'name-lookup',
    });

    let resolveReject: () => void = () => {};
    jest.mocked(rejectEtransferImport).mockImplementation(
      () => new Promise((resolve) => { resolveReject = () => resolve(undefined); })
    );

    renderPage();
    await screen.findByText('CAI FANG WU');
    await user.click(screen.getByRole('button', { name: 'Reject' }));

    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText(/Reason/), 'testing in-flight dismiss');
    await user.click(within(dialog).getByRole('button', { name: 'Reject' }));

    // The reject request is now in flight (unresolved) — trying to dismiss the
    // dialog via its close button must not succeed while it's pending, since
    // doing so would let a later reopen for a different import be silently
    // clobbered once this request eventually resolves.
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    resolveReject();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });
  describe('dev-only mock e-Transfers', () => {
    const originalProjectId = process.env.REACT_APP_FIREBASE_PROJECT_ID;
    afterEach(() => { process.env.REACT_APP_FIREBASE_PROJECT_ID = originalProjectId; });

    it('is hidden on the production Firebase project', async () => {
      process.env.REACT_APP_FIREBASE_PROJECT_ID = 'badminton-ledger-prod';
      renderPage();
      expect(await screen.findByText(/Pending review/)).toBeInTheDocument();
      expect(screen.queryByTestId('dev-mock-etransfers')).not.toBeInTheDocument();
    });

    it('queues mocks filled from a player and imports them for review', async () => {
      process.env.REACT_APP_FIREBASE_PROJECT_ID = 'badminton-ledger';
      const user = userEvent.setup();
      const { id, ...player } = makePlayer();
      seedClubDoc('players', id, player);
      renderPage();

      const panel = within(await screen.findByTestId('dev-mock-etransfers'));
      await user.selectOptions(panel.getByLabelText('Fill from player'), 'p1');
      expect(panel.getByLabelText('Sender name')).toHaveValue('Cai Wu');
      await user.type(panel.getByLabelText('Amount'), '7.5');
      await user.click(panel.getByRole('button', { name: 'Add to batch' }));
      await user.click(panel.getByRole('button', { name: 'Import 1 mock e-Transfer' }));

      expect(panel.getByText(/has no email on file/)).toBeInTheDocument();
      expect(await screen.findByText(
        'Found 1 mock e-Transfer(s) — 1 new, added below for review. 1 had no sender email, so they matched by'
        + ' name only and always need review unless a saved payer mapping exists.'
      )).toBeInTheDocument();
      expect(await screen.findByText('Pending review (1)')).toBeInTheDocument();
      expect(searchEtransferEmails).not.toHaveBeenCalled();
    });

    it('reports auto-settled mocks in the scan banner, like a Gmail scan', async () => {
      process.env.REACT_APP_FIREBASE_PROJECT_ID = 'badminton-ledger';
      const user = userEvent.setup();
      const { id, ...player } = makePlayer({ balance: 0, owed: 20 });
      seedClubDoc('players', id, player);
      seedClubDoc('sessions', 'unpaid', {
        date: ts('2026-08-01'),
        players: [{ id: 'p1', percentage: 100, cost: 20, paid: false, paidVia: null, comped: false, highlighted: false }],
      });
      renderPage();

      const panel = within(await screen.findByTestId('dev-mock-etransfers'));
      await user.type(panel.getByLabelText('Sender name'), 'Cai Wu');
      await user.type(panel.getByLabelText('Sender email'), 'cai@example.com');
      for (const amount of ['12', '8']) {
        await user.type(panel.getByLabelText('Amount'), amount);
        await user.click(panel.getByRole('button', { name: 'Add to batch' }));
      }
      await user.click(panel.getByRole('button', { name: 'Import 2 mock e-Transfers' }));

      expect(await screen.findByText(
        'Found 2 mock e-Transfer(s) — 2 new; 2 exact payments automatically settled.'
      )).toBeInTheDocument();
      expect(screen.getByText('Auto-settled 2 payments')).toBeInTheDocument();
      expect(screen.getByText('Paid off: Cai Wu.')).toBeInTheDocument();
    });
  });
});
