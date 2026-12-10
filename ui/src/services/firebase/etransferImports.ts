import {
  doc,
  getDoc,
  getDocs,
  setDoc,
  deleteDoc,
  query,
  where,
  serverTimestamp,
  runTransaction,
  increment,
  Timestamp,
} from 'firebase/firestore';
import { db, refs, auth } from './client';
import { serviceCall, toJSDate } from './utils';
import { fetchSessions } from './sessions';
import { formatPlayerName } from './players';
import { isDevToolsEnabled } from '../../utils/devTools';
import {
  searchEtransferEmails,
  DEFAULT_ETRANSFER_SENDER_ADDRESS,
  getDefaultEtransferSearchAfterDate,
  type ParsedEtransferEmail,
} from './gmail';
import type {
  EtransferApplicationMethod,
  EtransferImport,
  EtransferSenderMapping,
  Player,
  SessionPlayer,
} from 'types';

export interface EtransferBatchApprovalInput {
  importId: string;
  playerId: string;
  amount: number;
  rememberMapping: boolean;
}

export interface EtransferBatchSettlement {
  importId: string;
  sessionId: string;
  sessionDate: Date;
  playerId: string;
  cost: number;
}

/** The oldest unpaid session for a player that stopped oldest-first settlement short. */
export interface EtransferBatchBlockingSession {
  playerId: string;
  sessionId: string;
  sessionDate: Date;
  cost: number;
  availableBalance: number;
}

export interface EtransferBatchPreview {
  inputs: EtransferBatchApprovalInput[];
  approvals: {
    importId: string;
    senderName: string;
    playerId: string;
    amount: number;
  }[];
  settlements: EtransferBatchSettlement[];
  blockingSessions: EtransferBatchBlockingSession[];
  startingBalances: Record<string, number>;
  startingOwed: Record<string, number>;
  endingBalances: Record<string, number>;
}

export interface EtransferBatchResult {
  approved: number;
  settled: number;
}

export interface EtransferImportResult {
  found: number;
  created: number;
  autoSettled: number;
  // Newly found emails skipped entirely (never even recorded as a pending
  // import) because their amount exceeded ignoreAboveAmount.
  ignored: number;
  // Players whose debt was settled automatically by this import.
  settledPlayerIds: string[];
}

/**
 * Default cutoff (dollars) above which a newly found e-Transfer is ignored
 * entirely — not recorded as a pending import at all, auto-settled or
 * otherwise — as a safety net against an unusually large/unexpected transfer
 * being picked up unattended. Clubs can override this via
 * Club.etransferIgnoreAboveAmount (see clubs.ts).
 */
export const DEFAULT_ETRANSFER_IGNORE_ABOVE_AMOUNT = 20;
export const DEFAULT_ETRANSFER_AUTO_SETTLE_EXACT_AMOUNTS = true;

/**
 * Converts a dollar amount to whole cents, rounding away any floating-point
 * noise (e.g. 0.07 + 0.01 in IEEE754 doubles). All settlement comparisons and
 * running-balance arithmetic use cents internally so amounts like $0.01 are
 * compared exactly, never through direct dollar-float comparison.
 */
function toCents(amount: number): number {
  return Math.round(amount * 100);
}

/** Converts whole cents back to a dollar amount for display/storage. */
function fromCents(cents: number): number {
  return cents / 100;
}

/** Normalizes a sender identity to the doc id used for its remembered mapping. */
function mappingKeyFor(senderEmail: string | null, senderName: string): string {
  if (senderEmail) return senderEmail.trim().toLowerCase();
  return `name:${senderName.trim().toLowerCase()}`;
}

function nameTokens(name: string): string[] {
  return name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .split(/[^a-z0-9\u00c0-\u024f\u4e00-\u9fff]+/)
    .filter(Boolean);
}

function tokenCounts(tokens: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
  return counts;
}

function containsAllTokens(haystack: string[], needles: string[]): boolean {
  const available = tokenCounts(haystack);
  for (const token of needles) {
    const remaining = available.get(token) ?? 0;
    if (remaining === 0) return false;
    available.set(token, remaining - 1);
  }
  return true;
}

function playerNameMatchScore(senderName: string, player: Player): number {
  const sender = nameTokens(senderName);
  const first = nameTokens(player.firstName);
  const last = nameTokens(player.lastName ?? '');
  const full = [...first, ...last];
  if (sender.length === 0 || first.length === 0) return 0;

  if (sender.join(' ') === full.join(' ')) return 100;
  if (sender.length === full.length && containsAllTokens(sender, full)) return 95;
  if (last.length > 0 && containsAllTokens(sender, full)) return 90;
  if (containsAllTokens(sender, first)) return 50;
  return 0;
}

/** Returns a player only when one candidate has a uniquely strongest name match. */
function findUniqueBestPlayerMatch(senderName: string, players: Player[]): Player | null {
  let bestScore = 0;
  let best: Player[] = [];

  for (const player of players) {
    const score = playerNameMatchScore(senderName, player);
    if (score > bestScore) {
      bestScore = score;
      best = [player];
    } else if (score > 0 && score === bestScore) {
      best.push(player);
    }
  }

  return best.length === 1 ? best[0] : null;
}

async function resolveSenderMatch(
  senderEmail: string | null,
  senderName: string,
  players: Player[]
): Promise<{ playerId: string | null; source: EtransferImport['matchSource'] }> {
  const mappedPlayerId = await lookupSenderMapping(senderEmail, senderName);
  if (mappedPlayerId && players.some((player) => player.id === mappedPlayerId)) {
    return { playerId: mappedPlayerId, source: 'mapping' };
  }

  const candidate = findUniqueBestPlayerMatch(
    senderName,
    players.filter((p) => !p.isGuest),
  );
  return candidate
    ? { playerId: candidate.id, source: 'name-lookup' }
    : { playerId: null, source: null };
}

async function fetchPlayersForMatching(): Promise<Player[]> {
  const snap = await getDocs(refs.players);
  return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Player, 'id'>) }));
}

function toEtransferImport(id: string, data: Record<string, unknown>): EtransferImport {
  return {
    id,
    gmailMessageId: (data.gmailMessageId as string) ?? id,
    gmailThreadId: (data.gmailThreadId as string) ?? '',
    subject: (data.subject as string) ?? '',
    senderName: (data.senderName as string) ?? '',
    senderEmail: (data.senderEmail as string | null) ?? null,
    amount: (data.amount as number) ?? 0,
    memo: (data.memo as string | null) ?? null,
    referenceNumber: (data.referenceNumber as string | null) ?? null,
    emailDate: data.emailDate as EtransferImport['emailDate'],
    status: (data.status as EtransferImport['status']) ?? 'pending',
    matchedPlayerId: (data.matchedPlayerId as string | null) ?? null,
    matchSource: (data.matchSource as EtransferImport['matchSource']) ?? null,
    reviewedByUid: (data.reviewedByUid as string | null) ?? null,
    reviewedAt: (data.reviewedAt as EtransferImport['reviewedAt']) ?? null,
    appliedAmount: (data.appliedAmount as number | null) ?? null,
    balanceLedgerEntryId: (data.balanceLedgerEntryId as string | null) ?? null,
    autoSettledSessionIds: (data.autoSettledSessionIds as string[] | undefined) ?? [],
    applicationMethod: (data.applicationMethod as EtransferApplicationMethod | null) ?? null,
    batchId: (data.batchId as string | null) ?? null,
    rejectionReason: (data.rejectionReason as string | null) ?? null,
    undoneByUid: (data.undoneByUid as string | null) ?? null,
    undoneAt: (data.undoneAt as EtransferImport['undoneAt']) ?? null,
    undoneReason: (data.undoneReason as string | null) ?? null,
    createdAt: data.createdAt as EtransferImport['createdAt'],
  };
}

/** Looks up a remembered sender→player mapping, by email first, then by name. */
async function lookupSenderMapping(senderEmail: string | null, senderName: string): Promise<string | null> {
  const key = mappingKeyFor(senderEmail, senderName);
  const snap = await getDoc(doc(refs.etransferSenderMappings, key));
  if (snap.exists()) return (snap.data().playerId as string) ?? null;

  // A mapping saved from an email that had no Reply-To would be keyed by name;
  // an email that does have Reply-To is keyed by email — check the name-keyed
  // form too so either shape of a previously-saved mapping is found.
  if (senderEmail) {
    const nameKey = mappingKeyFor(null, senderName);
    const byName = await getDoc(doc(refs.etransferSenderMappings, nameKey));
    if (byName.exists()) return (byName.data().playerId as string) ?? null;
  }
  return null;
}

/** Saves (or updates) a remembered sender→player mapping. */
export async function saveEtransferSenderMapping(
  senderEmail: string | null,
  senderName: string,
  playerId: string
): Promise<void> {
  return serviceCall('saveEtransferSenderMapping', async () => {
    const key = mappingKeyFor(senderEmail, senderName);
    await setDoc(doc(refs.etransferSenderMappings, key), {
      senderName,
      senderEmail: senderEmail?.trim().toLowerCase() ?? null,
      playerId,
      updatedAt: serverTimestamp(),
    });
  });
}

export async function fetchEtransferSenderMappings(): Promise<EtransferSenderMapping[]> {
  return serviceCall('fetchEtransferSenderMappings', async () => {
    const snap = await getDocs(refs.etransferSenderMappings);
    return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<EtransferSenderMapping, 'id'>) }));
  });
}

export async function deleteEtransferSenderMapping(id: string): Promise<void> {
  return serviceCall('deleteEtransferSenderMapping', async () => {
    await deleteDoc(doc(refs.etransferSenderMappings, id));
  });
}

/**
 * Searches Gmail for new Interac e-Transfer autodeposit emails from the given
 * sender address (or the standard Interac address by default) and records each
 * one not already seen as a `pending` import — using the Gmail message id as the
 * Firestore doc id makes this naturally idempotent, so it's always safe to
 * re-run. Each new import is pre-matched to a player, preferring a remembered
 * sender mapping over a plain name lookup. A newly found, matched transfer is
 * automatically applied only when its amount exactly equals the player's full
 * unpaid-session debt and the session records reconcile with that debt. Without
 * a payer email, a name-only suggestion needs an admin-confirmed mapping first.
 * Automatic application can be disabled per search, in which case every new
 * import remains pending for admin review.
 * Any newly found email above ignoreAboveAmount is skipped entirely — never
 * recorded as a pending import at all — so an unusually large/unexpected
 * transfer isn't picked up unattended.
 */
export async function importEtransferEmails(
  senderAddress: string | string[] = DEFAULT_ETRANSFER_SENDER_ADDRESS,
  searchAfterDate: string = getDefaultEtransferSearchAfterDate(),
  ignoreAboveAmount: number = DEFAULT_ETRANSFER_IGNORE_ABOVE_AMOUNT,
  customGmailQuery?: string | null,
  autoSettleExactAmounts: boolean = true
): Promise<EtransferImportResult> {
  return serviceCall('importEtransferEmails', async () => {
    const allFound = await searchEtransferEmails(senderAddress, searchAfterDate, customGmailQuery);
    return processFoundEtransferEmails(allFound, ignoreAboveAmount, autoSettleExactAmounts);
  });
}

export interface MockEtransferInput {
  senderName: string;
  senderEmail?: string | null;
  amount: number;
  memo?: string | null;
  emailDate?: Date;
}

/**
 * DEV ONLY: records fake autodeposit emails as if a Gmail scan had just found
 * them, running the same matching and auto-settle pipeline as a real scan.
 * Refuses to run outside the development Firebase project.
 */
export async function importMockEtransferEmails(
  mocks: MockEtransferInput[],
  ignoreAboveAmount: number = DEFAULT_ETRANSFER_IGNORE_ABOVE_AMOUNT,
  autoSettleExactAmounts: boolean = true
): Promise<EtransferImportResult> {
  return serviceCall('importMockEtransferEmails', async () => {
    if (!isDevToolsEnabled()) {
      throw new Error('Mock e-Transfers are only available in development.');
    }
    const now = Date.now();
    const emails: ParsedEtransferEmail[] = mocks.map((mock, i) => {
      if (!mock.senderName.trim()) throw new Error('Each mock e-Transfer needs a sender name.');
      if (!Number.isFinite(mock.amount) || mock.amount <= 0) {
        throw new Error('Each mock e-Transfer needs an amount above $0.');
      }
      // Shaped like a real Gmail autodeposit so it flows through as a real
      // transaction on the dev database.
      const id = randomChars('0123456789abcdef', 16);
      const amount = Math.round(mock.amount * 100) / 100;
      const senderName = mock.senderName.trim();
      return {
        gmailMessageId: id,
        gmailThreadId: id,
        subject: `Interac e-Transfer: You've received $${amount.toFixed(2)} from ${senderName}`
          + ' and it has been automatically deposited.',
        senderName,
        senderEmail: mock.senderEmail?.trim().toLowerCase() || null,
        amount,
        memo: mock.memo?.trim() || null,
        referenceNumber: `C1A${randomChars('ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789', 9)}`,
        emailDate: mock.emailDate ?? new Date(now + i),
      };
    });
    return processFoundEtransferEmails(emails, ignoreAboveAmount, autoSettleExactAmounts);
  });
}

function randomChars(alphabet: string, length: number): string {
  let out = '';
  for (let i = 0; i < length; i += 1) out += alphabet[Math.floor(Math.random() * alphabet.length)];
  return out;
}

async function processFoundEtransferEmails(
  allFound: ParsedEtransferEmail[],
  ignoreAboveAmount: number,
  autoSettleExactAmounts: boolean
): Promise<EtransferImportResult> {
  if (allFound.length === 0) return { found: 0, created: 0, autoSettled: 0, ignored: 0, settledPlayerIds: [] };

  const ignoreAboveCents = toCents(ignoreAboveAmount);
  const parsed = allFound.filter((p) => toCents(p.amount) <= ignoreAboveCents);
  const ignored = allFound.length - parsed.length;
  if (parsed.length === 0) {
    return { found: allFound.length, created: 0, autoSettled: 0, ignored, settledPlayerIds: [] };
  }

  // A club's search results are a handful of emails at a time, so checking
  // each message id individually keeps this simple and avoids Firestore's
  // 30-item cap on `in` queries — no chunking needed.
  const existsChecks = await Promise.all(
    parsed.map((p) => getDoc(doc(refs.etransferImports, p.gmailMessageId)))
  );
  const toCreate = parsed.filter((_, i) => !existsChecks[i].exists());
  const players = toCreate.length > 0 ? await fetchPlayersForMatching() : [];

  const newImports: EtransferImport[] = [];
  const orderedToCreate = [...toCreate].sort(
    (a, b) => a.emailDate.getTime() - b.emailDate.getTime()
  );
  for (const email of orderedToCreate) {
    newImports.push(await createPendingImport(email, players));
  }

  let autoSettled = 0;
  const settledPlayerIds = new Set<string>();
  if (!autoSettleExactAmounts) {
    return { found: allFound.length, created: toCreate.length, autoSettled, ignored, settledPlayerIds: [] };
  }

  // Only confidently matched imports (sender email, or an admin-confirmed
  // mapping) may be applied without review; name-only guesses never are.
  const isConfidentMatch = (imp: EtransferImport) => !!imp.matchedPlayerId
    && (!!imp.senderEmail || imp.matchSource === 'mapping')
    && toCents(imp.amount) > 0;

  // A payment qualifies when it exactly equals either the unpaid session
  // debt alone (prepaid balance left untouched) or the combined amount due
  // (owed minus balance), which also clears an overdraft or uses up credit.
  const matchesDebt = (amountCents: number, owed: number, balance: number) => {
    const owedCents = toCents(owed);
    const dueCents = owedCents - toCents(balance);
    return owedCents > 0 && (amountCents === owedCents || (dueCents > 0 && amountCents === dueCents));
  };

  // Applies the given imports as one batch only if together they exactly
  // cover the player's whole debt, re-checked against a fresh preview.
  const settleIfExact = async (
    playerId: string,
    imports: EtransferImport[],
    applicationMethod: EtransferApplicationMethod
  ): Promise<boolean> => {
    const preview = await previewEtransferApprovalBatch(imports.map((imp) => ({
      importId: imp.id,
      playerId,
      amount: imp.amount,
      rememberMapping: false,
    })));
    const totalCents = imports.reduce((sum, imp) => sum + toCents(imp.amount), 0);
    const startingOwedCents = toCents(preview.startingOwed[playerId] ?? 0);
    const settledCents = preview.settlements
      .filter((settlement) => settlement.playerId === playerId)
      .reduce((sum, settlement) => sum + toCents(settlement.cost), 0);
    const stillExact = matchesDebt(
      totalCents, preview.startingOwed[playerId] ?? 0, preview.startingBalances[playerId] ?? 0
    )
      && settledCents === startingOwedCents
      && !preview.blockingSessions.some((session) => session.playerId === playerId);
    if (!stillExact) return false;
    await applyEtransferApprovalBatch(preview, { applicationMethod });
    return true;
  };

  const playerById = new Map(players.map((player) => [player.id, player]));
  const settledImportIds = new Set<string>();
  for (const etransferImport of newImports) {
    const matchedPlayer = etransferImport.matchedPlayerId
      ? playerById.get(etransferImport.matchedPlayerId)
      : null;
    if (
      !matchedPlayer
      || !isConfidentMatch(etransferImport)
      || !matchesDebt(toCents(etransferImport.amount), matchedPlayer.owed ?? 0, matchedPlayer.balance ?? 0)
    ) {
      continue;
    }
    if (await settleIfExact(matchedPlayer.id, [etransferImport], 'auto-exact-owed')) {
      settledImportIds.add(etransferImport.id);
      settledPlayerIds.add(matchedPlayer.id);
      autoSettled += 1;
    }
  }

  // A player may pay one debt in several transfers. When every pending
  // transfer from that player is confidently matched and together they
  // exactly equal what they owe, settle them as one batch. Any mismatch is
  // left pending for a human to review.
  const playersWithNewPending = new Set(
    newImports
      .filter((imp) => !settledImportIds.has(imp.id) && imp.matchedPlayerId)
      .map((imp) => imp.matchedPlayerId as string)
  );
  if (playersWithNewPending.size > 0) {
    const [pendingImports, freshPlayers] = await Promise.all([
      fetchPendingEtransferImports(),
      fetchPlayersForMatching(),
    ]);
    const freshPlayerById = new Map(freshPlayers.map((player) => [player.id, player]));
    const newImportIds = new Set(newImports.map((imp) => imp.id));
    for (const playerId of playersWithNewPending) {
      const player = freshPlayerById.get(playerId);
      const playerPending = pendingImports
        .filter((imp) => imp.matchedPlayerId === playerId)
        .sort((a, b) => (toJSDate(a.emailDate)?.getTime() ?? 0) - (toJSDate(b.emailDate)?.getTime() ?? 0));
      if (!player || playerPending.length < 2 || !playerPending.every(isConfidentMatch)) continue;
      const totalCents = playerPending.reduce((sum, imp) => sum + toCents(imp.amount), 0);
      if (!matchesDebt(totalCents, player.owed ?? 0, player.balance ?? 0)) continue;
      if (await settleIfExact(playerId, playerPending, 'auto-sum-owed')) {
        autoSettled += playerPending.filter((imp) => newImportIds.has(imp.id)).length;
        settledPlayerIds.add(playerId);
      }
    }
  }

  return {
    found: allFound.length,
    created: toCreate.length,
    autoSettled,
    ignored,
    settledPlayerIds: [...settledPlayerIds],
  };
}

async function createPendingImport(email: ParsedEtransferEmail, players: Player[]): Promise<EtransferImport> {
  const match = await resolveSenderMatch(email.senderEmail, email.senderName, players);

  await setDoc(doc(refs.etransferImports, email.gmailMessageId), {
    gmailMessageId: email.gmailMessageId,
    gmailThreadId: email.gmailThreadId,
    subject: email.subject,
    senderName: email.senderName,
    senderEmail: email.senderEmail,
    amount: email.amount,
    memo: email.memo,
    referenceNumber: email.referenceNumber,
    emailDate: email.emailDate,
    status: 'pending',
    matchedPlayerId: match.playerId,
    matchSource: match.source,
    createdAt: serverTimestamp(),
  });
  return {
    id: email.gmailMessageId,
    gmailMessageId: email.gmailMessageId,
    gmailThreadId: email.gmailThreadId,
    subject: email.subject,
    senderName: email.senderName,
    senderEmail: email.senderEmail,
    amount: email.amount,
    memo: email.memo,
    referenceNumber: email.referenceNumber,
    emailDate: Timestamp.fromDate(email.emailDate),
    status: 'pending',
    matchedPlayerId: match.playerId,
    matchSource: match.source,
  };
}

/** The pending review queue, newest email first. */
export async function fetchPendingEtransferImports(): Promise<EtransferImport[]> {
  return serviceCall('fetchPendingEtransferImports', async () => {
    const snap = await getDocs(query(refs.etransferImports, where('status', '==', 'pending')));
    return snap.docs
      .map((d) => toEtransferImport(d.id, d.data()))
      .sort((a, b) => (toJSDate(b.emailDate)?.getTime() ?? 0) - (toJSDate(a.emailDate)?.getTime() ?? 0));
  });
}

/** Previously reviewed imports (applied, rejected, or undone), newest first. */
export async function fetchEtransferImportHistory(): Promise<EtransferImport[]> {
  return serviceCall('fetchEtransferImportHistory', async () => {
    const snap = await getDocs(
      query(refs.etransferImports, where('status', 'in', ['applied', 'rejected', 'undone']))
    );
    return snap.docs
      .map((d) => toEtransferImport(d.id, d.data()))
      .sort((a, b) => (toJSDate(b.emailDate)?.getTime() ?? 0) - (toJSDate(a.emailDate)?.getTime() ?? 0));
  });
}

/**
 * Builds the human-review preview for a group of pending imports. Credits are
 * pooled per player, then whole unpaid sessions are covered oldest-first. If
 * the oldest remaining session is not affordable, newer sessions are not
 * skipped.
 */
export async function previewEtransferApprovalBatch(
  rawInputs: EtransferBatchApprovalInput[]
): Promise<EtransferBatchPreview> {
  return serviceCall('previewEtransferApprovalBatch', async () => {
    if (rawInputs.length === 0) throw new Error('Select at least one pending import.');
    if (new Set(rawInputs.map((input) => input.importId)).size !== rawInputs.length) {
      throw new Error('The batch contains a duplicate import.');
    }
    // Normalize every amount to the nearest cent up front so it can never drift
    // from the cent-based math used below for settlements/ledger entries — e.g.
    // an amount like 10.005 (possible via manual entry) would otherwise credit
    // $10.01 to the balance while recording an unrounded $10.005 as "applied".
    const inputs = rawInputs.map((input) => ({ ...input, amount: fromCents(toCents(input.amount)) }));

    const [importSnaps, players, sessions] = await Promise.all([
      Promise.all(inputs.map((input) => getDoc(doc(refs.etransferImports, input.importId)))),
      fetchPlayersForMatching(),
      fetchSessions({ orderDirection: 'asc' }),
    ]);
    const playerById = new Map(players.map((player) => [player.id, player]));
    const approvals = inputs.map((input, index) => {
      const snap = importSnaps[index];
      if (!snap.exists()) throw new Error(`Import ${input.importId} was not found.`);
      if (snap.data().status !== 'pending') {
        throw new Error(`Import ${input.importId} has already been reviewed.`);
      }
      if (!playerById.has(input.playerId)) throw new Error('A selected player no longer exists.');
      if (!Number.isFinite(input.amount) || input.amount <= 0) {
        throw new Error('Every selected import needs a valid positive amount.');
      }
      return {
        importId: input.importId,
        senderName: (snap.data().senderName as string) ?? '',
        playerId: input.playerId,
        amount: input.amount,
      };
    });

    const selectedPlayerIds = [...new Set(inputs.map((input) => input.playerId))];
    const startingBalances: Record<string, number> = {};
    const startingOwed: Record<string, number> = {};
    const endingBalanceCents: Record<string, number> = {};
    for (const playerId of selectedPlayerIds) {
      const player = playerById.get(playerId)!;
      startingBalances[playerId] = player.balance ?? 0;
      startingOwed[playerId] = player.owed ?? 0;
      const creditCents = inputs
        .filter((input) => input.playerId === playerId)
        .reduce((sum, input) => sum + toCents(input.amount), 0);
      endingBalanceCents[playerId] = toCents(startingBalances[playerId]) + creditCents;
    }

    const settlements: EtransferBatchSettlement[] = [];
    const blockingSessions: EtransferBatchBlockingSession[] = [];
    for (const playerId of selectedPlayerIds) {
      const playerInputs = inputs.filter((input) => input.playerId === playerId);
      const fundingImportId = playerInputs[playerInputs.length - 1].importId;
      for (const session of sessions) {
        const participant = session.players.find((entry) => entry.id === playerId);
        if (!participant || participant.cost <= 0) continue;
        const paidVia = participant.paidVia
          ?? (participant.comped ? 'comp' : participant.paid ? 'etransfer' : null);
        if (paidVia !== null) continue;
        const costCents = toCents(participant.cost);
        if (costCents > endingBalanceCents[playerId]) {
          // The oldest remaining unpaid session for this player is not affordable —
          // record it so the UI can explain why settlement stopped here, even if a
          // later (newer) unpaid session would otherwise have been affordable.
          blockingSessions.push({
            playerId,
            sessionId: session.id,
            sessionDate: session.date,
            cost: participant.cost,
            availableBalance: fromCents(endingBalanceCents[playerId]),
          });
          break;
        }

        endingBalanceCents[playerId] -= costCents;
        settlements.push({
          importId: fundingImportId,
          sessionId: session.id,
          sessionDate: session.date,
          playerId,
          cost: participant.cost,
        });
      }
    }

    const endingBalances: Record<string, number> = {};
    for (const playerId of selectedPlayerIds) {
      endingBalances[playerId] = fromCents(endingBalanceCents[playerId]);
    }

    return {
      inputs: inputs.map((input) => ({ ...input })),
      approvals,
      settlements,
      blockingSessions,
      startingBalances,
      startingOwed,
      endingBalances,
    };
  });
}

/**
 * Revalidates and applies a reviewed preview. Individual operations remain
 * transactional and auditable; if anything changed since preview, no operation
 * starts until the admin reviews a fresh plan.
 */
export async function applyEtransferApprovalBatch(
  reviewed: EtransferBatchPreview,
  options: { applicationMethod?: EtransferApplicationMethod } = {}
): Promise<EtransferBatchResult> {
  return serviceCall('applyEtransferApprovalBatch', async () => {
    const fresh = await previewEtransferApprovalBatch(reviewed.inputs);
    const signature = (preview: EtransferBatchPreview) => JSON.stringify({
      approvals: preview.approvals,
      settlements: preview.settlements.map((item) => ({
        importId: item.importId,
        sessionId: item.sessionId,
        playerId: item.playerId,
        cost: item.cost,
      })),
      startingBalances: preview.startingBalances,
      startingOwed: preview.startingOwed,
      endingBalances: preview.endingBalances,
    });
    if (signature(fresh) !== signature(reviewed)) {
      throw new Error('The batch changed since it was reviewed. Review it again before approving.');
    }

    // Stamped on every import applied in this call so the review history can
    // group them back into one expandable batch entry.
    const batchId = doc(refs.balanceLedger).id;
    const importRefs = fresh.inputs.map((input) => doc(refs.etransferImports, input.importId));
    const playerIds = [...new Set(fresh.inputs.map((input) => input.playerId))];
    const playerRefs = playerIds.map((playerId) => doc(refs.players, playerId));
    const allSessionRefs = (await getDocs(refs.sessions)).docs.map((snap) => snap.ref);
    const estimatedWrites = fresh.inputs.length * 3 + fresh.settlements.length * 2 + playerIds.length;
    if (estimatedWrites > 450) throw new Error('This batch is too large. Select fewer imports and review again.');

    await runTransaction(db, async (tx) => {
      const [importSnaps, playerSnaps, sessionSnaps] = await Promise.all([
        Promise.all(importRefs.map((ref) => tx.get(ref))),
        Promise.all(playerRefs.map((ref) => tx.get(ref))),
        Promise.all(allSessionRefs.map((ref) => tx.get(ref))),
      ]);
      const playerSnapById = new Map(playerSnaps.map((snap) => [snap.id, snap]));
      const sessionSnapById = new Map(sessionSnaps.map((snap) => [snap.id, snap]));

      fresh.inputs.forEach((input, index) => {
        const snap = importSnaps[index];
        if (!snap.exists() || snap.data().status !== 'pending') {
          throw new Error('A selected import changed. Review the batch again.');
        }
      });
      for (const playerId of playerIds) {
        const snap = playerSnapById.get(playerId);
        if (!snap?.exists()) throw new Error('A selected player no longer exists.');
        if (((snap.data().balance as number) ?? 0) !== fresh.startingBalances[playerId]) {
          throw new Error('A player balance changed. Review the batch again.');
        }
        if (((snap.data().owed as number) ?? 0) !== fresh.startingOwed[playerId]) {
          throw new Error('A player debt changed. Review the batch again.');
        }
      }
      const orderedSessionSnaps = [...sessionSnaps].sort(
        (a, b) => (toJSDate(a.data().date)?.getTime() ?? 0) - (toJSDate(b.data().date)?.getTime() ?? 0)
      );
      const transactionSettlements: { sessionId: string; playerId: string; cost: number }[] = [];
      for (const playerId of playerIds) {
        let availableCents = toCents(((playerSnapById.get(playerId)!.data().balance as number) ?? 0))
          + fresh.inputs
            .filter((input) => input.playerId === playerId)
            .reduce((sum, input) => sum + toCents(input.amount), 0);
        for (const sessionSnap of orderedSessionSnaps) {
          const participant = (sessionSnap.data().players as SessionPlayer[])
            .find((entry) => entry.id === playerId);
          if (!participant || participant.cost <= 0) continue;
          const paidVia = participant.paidVia
            ?? (participant.comped ? 'comp' : participant.paid ? 'etransfer' : null);
          if (paidVia !== null) continue;
          const costCents = toCents(participant.cost);
          if (costCents > availableCents) break;
          availableCents -= costCents;
          transactionSettlements.push({
            sessionId: sessionSnap.id,
            playerId,
            cost: participant.cost,
          });
        }
      }
      const reviewedSettlements = fresh.settlements.map(({ sessionId, playerId, cost }) => ({
        sessionId,
        playerId,
        cost,
      }));
      if (JSON.stringify(transactionSettlements) !== JSON.stringify(reviewedSettlements)) {
        throw new Error('An owed session changed. Review the batch again.');
      }

      const runningBalanceCents: Record<string, number> = {};
      for (const playerId of playerIds) runningBalanceCents[playerId] = toCents(fresh.startingBalances[playerId]);
      const reviewedByUid = auth.currentUser?.uid ?? null;
      fresh.inputs.forEach((input, index) => {
        const importData = importSnaps[index].data();
        const ledgerRef = doc(refs.balanceLedger);
        const beforeCents = runningBalanceCents[input.playerId];
        runningBalanceCents[input.playerId] += toCents(input.amount);
        const settledSessionIds = fresh.settlements
          .filter((settlement) => settlement.importId === input.importId)
          .map((settlement) => settlement.sessionId);

        tx.set(ledgerRef, {
          playerId: input.playerId,
          sessionId: null,
          delta: input.amount,
          balanceBefore: fromCents(beforeCents),
          balanceAfter: fromCents(runningBalanceCents[input.playerId]),
          reason: 'etransfer-import',
          note: `Gmail e-Transfer from ${(importData.senderName as string) ?? 'unknown sender'}`,
          walletAdjustment: true,
          batchId,
          batchSequence: index,
          createdAt: serverTimestamp(),
        });
        tx.update(importRefs[index], {
          status: 'applied',
          matchedPlayerId: input.playerId,
          appliedAmount: input.amount,
          balanceLedgerEntryId: ledgerRef.id,
          autoSettledSessionIds: settledSessionIds,
          applicationMethod: options.applicationMethod ?? 'manual',
          batchId,
          reviewedByUid,
          reviewedAt: serverTimestamp(),
        });
        if (input.rememberMapping) {
          const senderName = (importData.senderName as string) ?? '';
          const senderEmail = (importData.senderEmail as string | null) ?? null;
          tx.set(doc(refs.etransferSenderMappings, mappingKeyFor(senderEmail, senderName)), {
            senderName,
            senderEmail: senderEmail?.trim().toLowerCase() ?? null,
            playerId: input.playerId,
            updatedAt: serverTimestamp(),
          });
        }
      });

      const updatedSessionPlayers = new Map<string, SessionPlayer[]>();
      for (const [settlementIndex, settlement] of fresh.settlements.entries()) {
        const snap = sessionSnapById.get(settlement.sessionId)!;
        const players = updatedSessionPlayers.get(settlement.sessionId)
          ?? (snap.data().players as SessionPlayer[]);
        updatedSessionPlayers.set(
          settlement.sessionId,
          players.map((entry) => entry.id === settlement.playerId
            ? {
                ...entry,
                paid: true,
                comped: false,
                paidVia: 'balance',
                paidBy: null,
                settledAt: Timestamp.now(),
                settledByEtransferImportId: settlement.importId,
              }
            : entry)
        );

        const beforeCents = runningBalanceCents[settlement.playerId];
        runningBalanceCents[settlement.playerId] -= toCents(settlement.cost);
        tx.set(doc(refs.balanceLedger), {
          playerId: settlement.playerId,
          sessionId: settlement.sessionId,
          delta: -settlement.cost,
          balanceBefore: fromCents(beforeCents),
          balanceAfter: fromCents(runningBalanceCents[settlement.playerId]),
          reason: 'settlement',
          note: `Settled from prepaid balance — session on ${settlement.sessionDate.toLocaleDateString()}`,
          walletAdjustment: true,
          batchId,
          batchSequence: fresh.inputs.length + settlementIndex,
          createdAt: serverTimestamp(),
        });
      }
      updatedSessionPlayers.forEach((players, sessionId) => {
        tx.update(doc(refs.sessions, sessionId), { players });
      });
      for (const playerId of playerIds) {
        const settledCostCents = fresh.settlements
          .filter((settlement) => settlement.playerId === playerId)
          .reduce((sum, settlement) => sum + toCents(settlement.cost), 0);
        tx.update(doc(refs.players, playerId), {
          balance: fromCents(runningBalanceCents[playerId]),
          ...(settledCostCents > 0 ? { owed: increment(-fromCents(settledCostCents)) } : {}),
        });
      }
    });

    return {
      approved: fresh.inputs.length,
      settled: fresh.settlements.length,
    };
  });
}

/**
 * Applies a reviewed import: credits the matched player's balance, logs a
 * `balanceLedger` entry (reason `'etransfer-import'`, undoable later), and marks
 * the import `applied`. `playerId`/`amount` are whatever the admin confirmed in
 * the review UI — not necessarily the original match/parsed amount, since both
 * are editable before applying. Note: unlike `applyEtransferApprovalBatch`,
 * this single-import path does not auto-settle owed sessions from the new
 * balance; it exists for direct/API use and isn't wired into the review UI.
 */
export async function applyEtransferImport(
  importId: string,
  options: { playerId: string; amount: number; rememberMapping: boolean }
): Promise<void> {
  return serviceCall('applyEtransferImport', async () => {
    if (!Number.isFinite(options.amount) || options.amount <= 0) {
      throw new Error('Enter a valid positive amount.');
    }
    // Normalize to the nearest cent so the ledger entry and appliedAmount agree
    // exactly (see the identical normalization in previewEtransferApprovalBatch).
    const amount = fromCents(toCents(options.amount));

    const importRef = doc(refs.etransferImports, importId);
    const uid = auth.currentUser?.uid ?? null;

    const { senderEmail, senderName } = await runTransaction(db, async (tx) => {
      const importSnap = await tx.get(importRef);
      if (!importSnap.exists()) throw new Error('Import record not found.');
      const importData = importSnap.data();
      if (importData.status !== 'pending') {
        throw new Error('This import has already been reviewed.');
      }

      const playerRef = doc(refs.players, options.playerId);
      const playerSnap = await tx.get(playerRef);
      if (!playerSnap.exists()) throw new Error('Selected player not found.');

      const before = (playerSnap.data().balance as number) ?? 0;
      const ledgerRef = doc(refs.balanceLedger);
      tx.update(playerRef, { balance: increment(amount) });
      tx.set(ledgerRef, {
        playerId: options.playerId,
        sessionId: null,
        delta: amount,
        balanceBefore: before,
        balanceAfter: before + amount,
        reason: 'etransfer-import',
        note: `Gmail e-Transfer from ${importData.senderName}` + (importData.memo ? ` — ${importData.memo}` : ''),
        walletAdjustment: true,
        createdAt: serverTimestamp(),
      });
      tx.update(importRef, {
        status: 'applied',
        matchedPlayerId: options.playerId,
        appliedAmount: amount,
        balanceLedgerEntryId: ledgerRef.id,
        applicationMethod: 'manual',
        reviewedByUid: uid,
        reviewedAt: serverTimestamp(),
      });

      return {
        senderEmail: (importData.senderEmail as string | null) ?? null,
        senderName: (importData.senderName as string) ?? '',
      };
    });

    if (options.rememberMapping) {
      await saveEtransferSenderMapping(senderEmail, senderName, options.playerId);
    }
  });
}

/**
 * Rejects a reviewed import (e.g. it's not actually a club payment, or the
 * amount/sender couldn't be resolved) without touching any balance. Already
 * rejected (or otherwise reviewed) imports are excluded from future searches
 * purely because their Gmail message id is already recorded in Firestore.
 */
export async function rejectEtransferImport(importId: string, reason: string): Promise<void> {
  return serviceCall('rejectEtransferImport', async () => {
    if (!reason.trim()) throw new Error('A reason is required.');

    const importRef = doc(refs.etransferImports, importId);
    // Read-check-write atomically so a concurrent apply/reject/dismiss of the
    // same import can't race past the pending-status check between the read
    // and the write.
    await runTransaction(db, async (tx) => {
      const importSnap = await tx.get(importRef);
      if (!importSnap.exists()) throw new Error('Import record not found.');
      if (importSnap.data().status !== 'pending') throw new Error('This import has already been reviewed.');

      tx.update(importRef, {
        status: 'rejected',
        rejectionReason: reason.trim(),
        reviewedByUid: auth.currentUser?.uid ?? null,
        reviewedAt: serverTimestamp(),
      });
    });
  });
}

/**
 * Dismisses a pending import for now without recording a permanent decision:
 * unlike reject/apply, this deletes the Firestore doc entirely (rather than
 * marking it reviewed), so the next Gmail search — which dedupes purely by
 * the Gmail message id already existing as a doc — will find and re-add it
 * fresh for review. No balance is touched since only pending imports can be
 * dismissed this way.
 */
export async function dismissEtransferImport(importId: string): Promise<void> {
  return serviceCall('dismissEtransferImport', async () => {
    const importRef = doc(refs.etransferImports, importId);
    // Read-check-delete atomically — see the identical note in rejectEtransferImport.
    await runTransaction(db, async (tx) => {
      const importSnap = await tx.get(importRef);
      if (!importSnap.exists()) throw new Error('Import record not found.');
      if (importSnap.data().status !== 'pending') throw new Error('This import has already been reviewed.');

      tx.delete(importRef);
    });
  });
}

/**
 * Reopens an applied, rejected, or legacy-undone import for review. Applied
 * imports first reverse the balance with a new offsetting ledger entry; rejected
 * and already-undone imports do not touch balances. Audit fields and original
 * ledger entries are retained.
 */
export async function undoEtransferImport(importId: string, reason: string): Promise<void> {
  return serviceCall('undoEtransferImport', async () => {
    if (!reason.trim()) throw new Error('A reason for undoing this is required.');

    const importRef = doc(refs.etransferImports, importId);
    const importBeforeUndo = await getDoc(importRef);
    if (!importBeforeUndo.exists()) throw new Error('Import record not found.');
    const beforeData = importBeforeUndo.data();
    const [playersForMatching, sessionsBeforeUndo] = await Promise.all([
      fetchPlayersForMatching(),
      beforeData.status === 'applied'
        ? fetchSessions({ orderDirection: 'asc' })
        : Promise.resolve([]),
    ]);
    const rematch = await resolveSenderMatch(
      (beforeData.senderEmail as string | null) ?? null,
      (beforeData.senderName as string) ?? '',
      playersForMatching
    );
    const matchedPlayerBeforeUndo = playersForMatching.find(
      (player) => player.id === beforeData.matchedPlayerId
    );
    const automaticSessionIds = sessionsBeforeUndo
      .filter((session) => session.players.some((entry) => (
        entry.id === beforeData.matchedPlayerId
        && entry.paidVia === 'balance'
        && !!entry.settledByEtransferImportId
      )))
      .map((session) => session.id);

    await runTransaction(db, async (tx) => {
      const importSnap = await tx.get(importRef);
      if (!importSnap.exists()) throw new Error('Import record not found.');
      const importData = importSnap.data();
      const previousStatus = importData.status as EtransferImport['status'];
      if (!['applied', 'rejected', 'undone'].includes(previousStatus)) {
        throw new Error('Only a reviewed import can be undone.');
      }

      const playerId = previousStatus === 'applied'
        ? importData.matchedPlayerId as string | null
        : null;
      const appliedAmount = previousStatus === 'applied'
        ? importData.appliedAmount as number | undefined
        : undefined;
      if (previousStatus === 'applied' && (!Number.isFinite(appliedAmount) || (appliedAmount ?? 0) <= 0)) {
        throw new Error('This applied import has no valid amount to reverse.');
      }
      const delta = previousStatus === 'applied' ? -(appliedAmount as number) : 0;
      const playerRef = playerId ? doc(refs.players, playerId) : null;
      const sessionIdsToInspect = previousStatus === 'applied' ? automaticSessionIds : [];
      const [playerSnap, settledSessionSnaps] = await Promise.all([
        playerRef ? tx.get(playerRef) : Promise.resolve(null),
        Promise.all(sessionIdsToInspect.map((sessionId) => tx.get(doc(refs.sessions, sessionId)))),
      ]);
      if (previousStatus === 'applied' && (!playerRef || !playerSnap?.exists())) {
        throw new Error('The credited player no longer exists, so this import cannot be safely undone.');
      }
      if (
        previousStatus === 'applied'
        && (
          ((playerSnap!.data().balance as number) ?? 0) !== matchedPlayerBeforeUndo?.balance
          || ((playerSnap!.data().owed as number) ?? 0) !== matchedPlayerBeforeUndo?.owed
        )
      ) {
        throw new Error('The player balance or debt changed. Try undo again with the latest data.');
      }

      const reversibleSessions: {
        ref: ReturnType<typeof doc>;
        players: SessionPlayer[];
        cost: number;
      }[] = [];
      if (playerId) {
        for (const sessionSnap of settledSessionSnaps) {
          if (!sessionSnap.exists()) continue;
          const players = sessionSnap.data().players as SessionPlayer[];
          const participant = players.find((entry) => entry.id === playerId);
          if (
            !participant
            || participant.paidVia !== 'balance'
            || !participant.settledByEtransferImportId
          ) {
            continue;
          }
          reversibleSessions.push({
            ref: sessionSnap.ref,
            cost: participant.cost,
            players: players.map((entry) => entry.id === playerId
              ? {
                  ...entry,
                  paid: false,
                  comped: false,
                  paidVia: null,
                  paidBy: null,
                  settledAt: Timestamp.now(),
                  settledByEtransferImportId: null,
                }
              : entry),
          });
        }
      }
      const playerBalance = playerSnap?.exists() ? ((playerSnap.data().balance as number) ?? 0) : 0;
      const sessionsToReopen: typeof reversibleSessions = [];
      let settlementRefundCents = 0;
      let balanceAfterUndoCents = toCents(playerBalance) + toCents(delta);
      if (balanceAfterUndoCents < 0) {
        for (const sessionId of [...sessionIdsToInspect].reverse()) {
          const session = reversibleSessions.find((candidate) => candidate.ref.id === sessionId);
          if (!session) continue;
          sessionsToReopen.push(session);
          settlementRefundCents += toCents(session.cost);
          balanceAfterUndoCents += toCents(session.cost);
          if (balanceAfterUndoCents >= 0) break;
        }
      }
      // Even after reopening every session this import auto-settled, the credited
      // money may have already been spent some OTHER way (a manual debit, a
      // different session paid from balance, etc.) since it was applied. Undoing
      // must never silently drive the player's prepaid balance negative — block
      // with a clear explanation instead, so the admin can resolve it first.
      if (previousStatus === 'applied' && balanceAfterUndoCents < 0) {
        throw new Error(
          'This e-Transfer credit has already been spent elsewhere, so undoing it would leave '
          + `${matchedPlayerBeforeUndo ? formatPlayerName(matchedPlayerBeforeUndo) : 'the player'} `
          + `at $${fromCents(balanceAfterUndoCents).toFixed(2)} (negative). Reverse whatever used that `
          + 'balance first, then undo this import.'
        );
      }

      tx.update(importRef, {
        status: 'pending',
        undoneByUid: auth.currentUser?.uid ?? null,
        undoneAt: serverTimestamp(),
        undoneReason: reason.trim(),
        matchedPlayerId: rematch.playerId,
        matchSource: rematch.source,
        autoSettledSessionIds: [],
        applicationMethod: null,
        // Clear apply-only bookkeeping so a reopened import that's later
        // rejected (rather than re-applied) doesn't keep looking like it's
        // still part of its old approval batch in history — see the history
        // grouping in EtransfersPage.tsx, which assumes batchId only appears
        // on imports that are still genuinely applied.
        batchId: null,
        appliedAmount: null,
        balanceLedgerEntryId: null,
      });

      if (playerRef && playerSnap?.exists()) {
        const before = (playerSnap.data().balance as number) ?? 0;
        let runningBalanceCents = toCents(before);
        for (const session of sessionsToReopen) {
          tx.update(session.ref, { players: session.players });
          tx.set(doc(refs.balanceLedger), {
            playerId,
            sessionId: session.ref.id,
            delta: session.cost,
            balanceBefore: fromCents(runningBalanceCents),
            balanceAfter: fromCents(runningBalanceCents + toCents(session.cost)),
            reason: 'settlement-undo',
            note: `Refunded automatic settlement — undoing e-Transfer import: ${reason.trim()}`,
            walletAdjustment: true,
            createdAt: serverTimestamp(),
          });
          runningBalanceCents += toCents(session.cost);
        }
        const netDelta = fromCents(toCents(delta) + settlementRefundCents);
        tx.update(playerRef, {
          balance: increment(netDelta),
          ...(settlementRefundCents > 0 ? { owed: increment(fromCents(settlementRefundCents)) } : {}),
        });
        tx.set(doc(refs.balanceLedger), {
          playerId,
          sessionId: null,
          delta,
          balanceBefore: fromCents(runningBalanceCents),
          balanceAfter: fromCents(runningBalanceCents + toCents(delta)),
          reason: 'etransfer-import-undo',
          note: `Reversed — undoing e-Transfer import: ${reason.trim()}`,
          walletAdjustment: true,
          createdAt: serverTimestamp(),
        });
      }
    });
  });
}
