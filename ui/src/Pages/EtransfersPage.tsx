import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged } from 'firebase/auth';
import {
  Container, Card, Button, Table, Spinner, Alert, Form, Modal, Badge, OverlayTrigger, Popover, Toast, ToastContainer,
} from 'react-bootstrap';
import { format } from 'date-fns';
import { Link } from 'react-router-dom';
import {
  fetchClub,
  fetchPendingEtransferImports,
  fetchEtransferImportHistory,
  importEtransferEmails,
  previewEtransferApprovalBatch,
  applyEtransferApprovalBatch,
  rejectEtransferImport,
  dismissEtransferImport,
  undoEtransferImport,
  fetchEtransferSenderMappings,
  saveEtransferSenderMapping,
  deleteEtransferSenderMapping,
  resolveEtransferSenderAddresses,
  formatPlayerName,
  DEFAULT_ETRANSFER_SENDER_ADDRESS,
  DEFAULT_ETRANSFER_SEARCH_WINDOW_DAYS,
  DEFAULT_ETRANSFER_IGNORE_ABOVE_AMOUNT,
  DEFAULT_ETRANSFER_AUTO_SETTLE_EXACT_AMOUNTS,
  ETRANSFER_SEARCH_WINDOW_PRESETS,
  resolveEtransferSearchAfterDate,
  type EtransferBatchPreview,
  type EtransferImportResult,
} from '../services/firebase';
import { toJSDate } from '../services/firebase/utils';
import {
  getGmailConnectionStatus, startGmailConnection, disconnectGmail, GmailConnectionRequiredError,
} from '../services/firebase/gmail';
import { auth } from '../services/firebase/client';
import DevMockEtransferPanel from '../components/DevMockEtransferPanel';
import { useAppSelector } from '../hooks';
import { selectAllPlayers } from '../features/players/playersSlice';
import { selectIsClubAdmin, selectCurrentClubId } from '../features/club/clubSlice';
import type { EtransferImport, EtransferSenderMapping } from '../types';

function describeImportResult(
  { found, created, autoSettled, ignored }: EtransferImportResult,
  ignoreAboveAmount: number,
  noun = 'email(s)'
): string {
  const pendingCreated = created - autoSettled;
  const alreadyReviewed = found - ignored - created;
  const ignoredNote = ignored > 0
    ? ` ${ignored} ignored (over $${ignoreAboveAmount.toFixed(2)}).`
    : '';
  if (found === 0) return 'No new autodeposit emails found.';
  if (created > 0) {
    return autoSettled > 0
      ? `Found ${found} ${noun} — ${created} new; ${autoSettled} exact payment`
        + `${autoSettled === 1 ? '' : 's'} automatically settled`
        + `${pendingCreated > 0 ? ` and ${pendingCreated} added below for review` : ''}.`
        + ignoredNote
      : `Found ${found} ${noun} — ${created} new, added below for review.${ignoredNote}`;
  }
  return alreadyReviewed > 0
    ? `Found ${found} ${noun} — all already reviewed.${ignoredNote}`
    : `Found ${found} ${noun} — all ignored (over $${ignoreAboveAmount.toFixed(2)}).`;
}

const money = (n: number) => `${n < 0 ? '-' : ''}$${Math.abs(n).toFixed(2)}`;

interface RowEdit {
  playerId: string;
  amount: string;
  remember: boolean;
  selected: boolean;
}

function initialRowEdit(imp: EtransferImport): RowEdit {
  return {
    playerId: imp.matchedPlayerId ?? '',
    amount: imp.amount.toFixed(2),
    // Only default to "remember" for a brand-new match (name lookup, or no match
    // at all) — a mapping that was already used to find this player doesn't need
    // to be re-saved every time.
    remember: imp.matchSource !== 'mapping',
    selected: !!imp.matchedPlayerId,
  };
}

const statusBadge = (status: EtransferImport['status']) => {
  switch (status) {
    case 'applied': return <Badge bg="success">Applied</Badge>;
    case 'rejected': return <Badge bg="secondary">Rejected</Badge>;
    case 'undone': return <Badge bg="warning" text="dark">Undone</Badge>;
    default: return <Badge bg="light" text="dark">Pending</Badge>;
  }
};

const isAutoApplied = (imp: EtransferImport) =>
  imp.applicationMethod === 'auto-exact-owed' || imp.applicationMethod === 'auto-sum-owed';

export default function EtransfersPage() {
  const isAdmin = useAppSelector(selectIsClubAdmin);
  const clubId = useAppSelector(selectCurrentClubId);
  const players = useAppSelector(selectAllPlayers);

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [pending, setPending] = useState<EtransferImport[]>([]);
  const [history, setHistory] = useState<EtransferImport[]>([]);
  const [rowEdits, setRowEdits] = useState<Record<string, RowEdit>>({});

  const [senderAddresses, setSenderAddresses] = useState([DEFAULT_ETRANSFER_SENDER_ADDRESS]);
  const [customGmailQuery, setCustomGmailQuery] = useState('');
  // null means "custom date" mode; otherwise a rolling window in days (recomputed fresh
  // from today on every search, so it never goes stale like a saved absolute date would).
  const [searchWindowDays, setSearchWindowDays] = useState<number | null>(DEFAULT_ETRANSFER_SEARCH_WINDOW_DAYS);
  const [customSearchDate, setCustomSearchDate] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState('');
  const [searchMessage, setSearchMessage] = useState('');
  const [importToast, setImportToast] = useState<{ title: string; body: string } | null>(null);
  const [uid, setUid] = useState(auth.currentUser?.uid);
  const [gmailConnected, setGmailConnected] = useState<boolean | null>(null);
  const [gmailEmailAddress, setGmailEmailAddress] = useState('');
  const [connectionError, setConnectionError] = useState('');
  const [authorizationUrl, setAuthorizationUrl] = useState('');
  const [waitingForConnection, setWaitingForConnection] = useState(false);
  const [connectionBusy, setConnectionBusy] = useState(false);
  const [checkingConnection, setCheckingConnection] = useState(false);
  const [connectionCheckMessage, setConnectionCheckMessage] = useState('');
  const connectionGeneration = useRef(0);
  const statusRequest = useRef(0);
  const pendingStatus = useRef<number | null>(null);
  const connectionAction = useRef(false);
  const currentScope = useRef({ clubId, uid, isAdmin });
  currentScope.current = { clubId, uid, isAdmin };

  useEffect(() => onAuthStateChanged(auth, (user) => setUid(user?.uid)), []);

  const isCurrentConnection = useCallback((generation: number) => (
    connectionGeneration.current === generation
    && currentScope.current.clubId === clubId
    && currentScope.current.uid === uid
    && currentScope.current.isAdmin
    && auth.currentUser?.uid === uid
  ), [clubId, uid]);

  const checkConnection = useCallback(async (showFeedback = false) => {
    if (!isAdmin || !clubId || !uid || connectionAction.current || pendingStatus.current !== null) return;
    const generation = connectionGeneration.current;
    const request = ++statusRequest.current;
    pendingStatus.current = request;
    setCheckingConnection(true);
    if (showFeedback) setConnectionCheckMessage('');
    try {
      const status = await getGmailConnectionStatus();
      if (!isCurrentConnection(generation) || request !== statusRequest.current) return;
      setGmailConnected(status.connected);
      setGmailEmailAddress(status.connected ? status.emailAddress || '' : '');
      setConnectionError('');
      if (showFeedback) {
        setConnectionCheckMessage(status.connected
          ? 'Connection checked: Gmail is connected. You can scan when ready.'
          : 'Connection checked: Gmail is not connected. Finish browser authorization and confirm the club, or start a new connection.');
      } else {
        setConnectionCheckMessage('');
      }
      if (status.connected) {
        setWaitingForConnection(false);
        setAuthorizationUrl('');
      }
    } catch (err) {
      if (!isCurrentConnection(generation) || request !== statusRequest.current) return;
      setGmailConnected(err instanceof GmailConnectionRequiredError ? false : null);
      setGmailEmailAddress('');
      setConnectionError(err instanceof Error ? err.message : 'Unable to check Gmail connection.');
      setConnectionCheckMessage('');
      setWaitingForConnection(false);
    } finally {
      if (pendingStatus.current === request) {
        pendingStatus.current = null;
        setCheckingConnection(false);
      }
    }
  }, [isAdmin, clubId, uid, isCurrentConnection]);

  useEffect(() => {
    connectionGeneration.current += 1;
    statusRequest.current += 1;
    pendingStatus.current = null;
    connectionAction.current = false;
    setGmailConnected(null);
    setGmailEmailAddress('');
    setConnectionError('');
    setAuthorizationUrl('');
    setWaitingForConnection(false);
    setConnectionBusy(false);
    setCheckingConnection(false);
    setConnectionCheckMessage('');
    setSearching(false);
    setSearchError('');
    setSearchMessage('');
    void checkConnection();
    const onVisible = () => {
      if (document.visibilityState === 'visible') void checkConnection();
    };
    const onFocus = () => { void checkConnection(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onFocus);
    return () => {
      connectionGeneration.current += 1;
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onFocus);
    };
  }, [checkConnection]);

  useEffect(() => {
    if (!waitingForConnection) return;
    const generation = connectionGeneration.current;
    const interval = window.setInterval(() => { void checkConnection(); }, 3000);
    const expiry = window.setTimeout(() => {
      if (!isCurrentConnection(generation)) return;
      statusRequest.current += 1;
      pendingStatus.current = null;
      setCheckingConnection(false);
      setConnectionCheckMessage('');
      setWaitingForConnection(false);
      setAuthorizationUrl('');
      setConnectionError('Gmail authorization link expired. Connect Gmail again to get a new link.');
    }, 10 * 60 * 1000);
    return () => {
      window.clearInterval(interval);
      window.clearTimeout(expiry);
    };
  }, [waitingForConnection, checkConnection, isCurrentConnection]);

  const handleConnect = async () => {
    if (!isAdmin || !clubId || !uid || connectionAction.current) return;
    const generation = connectionGeneration.current;
    connectionAction.current = true;
    statusRequest.current += 1;
    pendingStatus.current = null;
    setConnectionBusy(true);
    setCheckingConnection(false);
    setConnectionCheckMessage('');
    setConnectionError('');
    setAuthorizationUrl('');
    setWaitingForConnection(false);
    try {
      const result = await startGmailConnection();
      if (!isCurrentConnection(generation)) return;
      setAuthorizationUrl(result.authorizationUrl);
      setWaitingForConnection(true);
    } catch (err) {
      if (isCurrentConnection(generation)) {
        setConnectionError(err instanceof Error ? err.message : 'Unable to start Gmail connection.');
      }
    } finally {
      if (isCurrentConnection(generation)) {
        connectionAction.current = false;
        setConnectionBusy(false);
      }
    }
  };

  const handleDisconnect = async () => {
    if (!isAdmin || !clubId || !uid || connectionAction.current) return;
    const generation = connectionGeneration.current;
    connectionAction.current = true;
    statusRequest.current += 1;
    pendingStatus.current = null;
    setConnectionBusy(true);
    setCheckingConnection(false);
    setConnectionCheckMessage('');
    setWaitingForConnection(false);
    setAuthorizationUrl('');
    setConnectionError('');
    try {
      await disconnectGmail();
      if (isCurrentConnection(generation)) {
        setGmailConnected(false);
        setGmailEmailAddress('');
      }
    } catch (err) {
      if (isCurrentConnection(generation)) {
        setConnectionError(err instanceof Error ? err.message : 'Unable to disconnect Gmail.');
      }
    } finally {
      if (isCurrentConnection(generation)) {
        connectionAction.current = false;
        setConnectionBusy(false);
      }
    }
  };
  const [autoSettleExactAmounts, setAutoSettleExactAmounts] = useState(
    DEFAULT_ETRANSFER_AUTO_SETTLE_EXACT_AMOUNTS
  );

  // Newly found emails above this amount are ignored entirely — never even
  // recorded as a pending import — as a safety net against an unusually
  // large/unexpected transfer being picked up unattended.
  const [ignoreAboveAmountInput, setIgnoreAboveAmountInput] = useState(String(DEFAULT_ETRANSFER_IGNORE_ABOVE_AMOUNT));

  const ignoreAboveAmount = useMemo(() => {
    if (!ignoreAboveAmountInput.trim()) return null;
    const parsed = Number(ignoreAboveAmountInput);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  }, [ignoreAboveAmountInput]);

  const searchWindowOptions = useMemo(() => {
    const presetDays = new Set(ETRANSFER_SEARCH_WINDOW_PRESETS.map((preset) => preset.days));
    const options = ETRANSFER_SEARCH_WINDOW_PRESETS.map((preset) => ({
      days: preset.days,
      label: `${preset.label} before today`,
    }));
    if (searchWindowDays != null && !presetDays.has(searchWindowDays)) {
      options.push({ days: searchWindowDays, label: `${searchWindowDays} days before today` });
    }
    return options;
  }, [searchWindowDays]);

  const searchAfterDate = useMemo(() => {
    // Custom mode with no date chosen yet shouldn't silently fall back to the
    // default window — leave it blank so the Search button stays disabled.
    if (searchWindowDays == null && !customSearchDate) return '';
    return resolveEtransferSearchAfterDate({
      etransferSearchWindowDays: searchWindowDays,
      etransferSearchAfterDate: customSearchDate,
    });
  }, [searchWindowDays, customSearchDate]);

  const [applyError, setApplyError] = useState<Record<string, string>>({});
  const [batchPreview, setBatchPreview] = useState<EtransferBatchPreview | null>(null);
  const [batchPreviewing, setBatchPreviewing] = useState(false);
  const [batchApplying, setBatchApplying] = useState(false);
  const [batchError, setBatchError] = useState('');
  const [batchMessage, setBatchMessage] = useState('');

  const [rejectTarget, setRejectTarget] = useState<EtransferImport | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [rejecting, setRejecting] = useState(false);
  const [rejectError, setRejectError] = useState('');

  const [dismissingIds, setDismissingIds] = useState<Set<string>>(new Set());
  const [dismissError, setDismissError] = useState<Record<string, string>>({});

  const [undoTarget, setUndoTarget] = useState<EtransferImport | null>(null);
  const [undoReason, setUndoReason] = useState('');
  const [undoing, setUndoing] = useState(false);
  const [undoError, setUndoError] = useState('');

  const [mappings, setMappings] = useState<EtransferSenderMapping[]>([]);
  const [mappingSavingIds, setMappingSavingIds] = useState<Set<string>>(new Set());
  const [mappingError, setMappingError] = useState('');

  const playerName = useCallback((id: string | null) => {
    if (!id) return '';
    const p = players.find((pl) => pl.id === id);
    return p ? formatPlayerName(p) : 'Unknown player';
  }, [players]);

  const load = useCallback(async (resetSearchOptions = false) => {
    if (!isAdmin) { setLoading(false); return; }
    setLoading(true);
    setLoadError('');
    try {
      const [club, pendingList, historyList, mappingList] = await Promise.all([
        clubId ? fetchClub(clubId) : Promise.resolve(null),
        fetchPendingEtransferImports(),
        fetchEtransferImportHistory(),
        fetchEtransferSenderMappings(),
      ]);
      const allowedSenders = resolveEtransferSenderAddresses(club);
      setSenderAddresses(allowedSenders);
      setCustomGmailQuery(club?.etransferCustomGmailQuery?.trim() || '');
      if (resetSearchOptions) {
        if (club?.etransferSearchWindowDays != null) {
          setSearchWindowDays(club.etransferSearchWindowDays);
          setCustomSearchDate('');
        } else if (club?.etransferSearchAfterDate) {
          setSearchWindowDays(null);
          setCustomSearchDate(club.etransferSearchAfterDate);
        } else {
          setSearchWindowDays(DEFAULT_ETRANSFER_SEARCH_WINDOW_DAYS);
          setCustomSearchDate('');
        }
        const resolvedIgnoreAbove = club?.etransferIgnoreAboveAmount ?? DEFAULT_ETRANSFER_IGNORE_ABOVE_AMOUNT;
        setIgnoreAboveAmountInput(String(resolvedIgnoreAbove));
        setAutoSettleExactAmounts(
          club?.etransferAutoSettleExactAmounts ?? DEFAULT_ETRANSFER_AUTO_SETTLE_EXACT_AMOUNTS
        );
      }
      setPending(pendingList);
      setHistory(historyList);
      setMappings(mappingList);
      setRowEdits((prev) => {
        const next = { ...prev };
        for (const imp of pendingList) {
          if (!next[imp.id]) next[imp.id] = initialRowEdit(imp);
        }
        return next;
      });
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Failed to load e-Transfer imports.');
    } finally {
      setLoading(false);
    }
  }, [isAdmin, clubId]);

  useEffect(() => { load(true); }, [load]);

  const handleSearch = async () => {
    if (ignoreAboveAmount == null) {
      setSearchError('Enter a valid transfer limit of $0 or more.');
      return;
    }
    const generation = connectionGeneration.current;
    setSearching(true);
    setSearchError('');
    setSearchMessage('');
    try {
      const result = await importEtransferEmails(
        senderAddresses,
        searchAfterDate,
        ignoreAboveAmount,
        customGmailQuery,
        autoSettleExactAmounts
      );
      if (!isCurrentConnection(generation)) return;
      const message = describeImportResult(result, ignoreAboveAmount);
      setSearchMessage(message);
      showImportToast(result);
      await load();
    } catch (err) {
      if (!isCurrentConnection(generation)) return;
      if (err instanceof GmailConnectionRequiredError) {
        setGmailConnected(false);
        setGmailEmailAddress('');
        setSearchMessage('Gmail needs authorization or its access was revoked. Authorize in your browser, then explicitly search again.');
        await handleConnect();
      } else {
        setSearchError(err instanceof Error ? err.message : 'Failed to search Gmail.');
      }
    } finally {
      if (isCurrentConnection(generation)) setSearching(false);
    }
  };

  // A pop-up for the outcome that matters most: debts paid off without review.
  const showImportToast = (result: EtransferImportResult) => {
    if (result.autoSettled === 0) return;
    const names = result.settledPlayerIds.map((id) => {
      const player = players.find((p) => p.id === id);
      return player ? formatPlayerName(player) : 'Unknown player';
    });
    setImportToast({
      title: `Auto-settled ${result.autoSettled} payment${result.autoSettled === 1 ? '' : 's'}`,
      body: `Paid off: ${names.join(', ')}.`,
    });
  };

  const updateRowEdit = (id: string, patch: Partial<RowEdit>) => {
    setRowEdits((prev) => ({ ...prev, [id]: { ...prev[id], ...patch } }));
  };

  const selectedCount = useMemo(
    () => pending.filter((imp) => (rowEdits[imp.id] ?? initialRowEdit(imp)).selected).length,
    [pending, rowEdits]
  );
  // Rows without a matched player can never be selected (their checkbox is
  // disabled), so "select all" should be considered fully checked once every
  // *selectable* row is selected — not compared against the total pending
  // count, which would never match whenever any row is unmatched.
  const selectableCount = useMemo(
    () => pending.filter((imp) => !!(rowEdits[imp.id] ?? initialRowEdit(imp)).playerId).length,
    [pending, rowEdits]
  );

  const handlePreviewBatch = async (only?: EtransferImport[]) => {
    const selected = only
      ?? pending.filter((imp) => (rowEdits[imp.id] ?? initialRowEdit(imp)).selected);
    setBatchError('');
    setBatchMessage('');
    setApplyError({});
    const inputs = selected.flatMap((imp) => {
      const edit = rowEdits[imp.id] ?? initialRowEdit(imp);
      const amount = parseFloat(edit.amount);
      if (!edit.playerId) {
        setApplyError((prev) => ({ ...prev, [imp.id]: 'Select which player this payment belongs to.' }));
        return [];
      }
      if (!Number.isFinite(amount) || amount <= 0) {
        setApplyError((prev) => ({ ...prev, [imp.id]: 'Enter a valid positive amount.' }));
        return [];
      }
      return [{
        importId: imp.id,
        playerId: edit.playerId,
        amount,
        rememberMapping: edit.remember,
      }];
    });
    if (inputs.length !== selected.length || inputs.length === 0) {
      if (selected.length === 0) setBatchError('Select at least one pending import.');
      return;
    }

    setBatchPreviewing(true);
    try {
      setBatchPreview(await previewEtransferApprovalBatch(inputs));
    } catch (err) {
      setBatchError(err instanceof Error ? err.message : 'Failed to prepare the batch review.');
    } finally {
      setBatchPreviewing(false);
    }
  };

  const handleApproveBatch = async () => {
    if (!batchPreview) return;
    setBatchApplying(true);
    setBatchError('');
    try {
      const result = await applyEtransferApprovalBatch(batchPreview);
      setBatchPreview(null);
      setBatchMessage(
        `Approved ${result.approved} transfer${result.approved === 1 ? '' : 's'} and settled `
        + `${result.settled} owed session${result.settled === 1 ? '' : 's'} from oldest to newest.`
      );
      await load();
    } catch (err) {
      setBatchError(err instanceof Error ? err.message : 'Failed to approve the batch.');
      await load();
    } finally {
      setBatchApplying(false);
    }
  };

  const handleConfirmReject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!rejectTarget) return;
    if (!rejectReason.trim()) { setRejectError('Enter a reason for rejecting this.'); return; }
    setRejecting(true);
    setRejectError('');
    try {
      await rejectEtransferImport(rejectTarget.id, rejectReason);
      setRejectTarget(null);
      setRejectReason('');
      await load();
    } catch (err) {
      setRejectError(err instanceof Error ? err.message : 'Failed to reject.');
    } finally {
      setRejecting(false);
    }
  };

  const handleDismiss = async (imp: EtransferImport) => {
    if (!window.confirm(
      `Ignore this e-Transfer from ${imp.senderName} for now? It will be picked up again next time you search Gmail.`
    )) return;
    setDismissError((prev) => ({ ...prev, [imp.id]: '' }));
    setDismissingIds((prev) => new Set(prev).add(imp.id));
    try {
      await dismissEtransferImport(imp.id);
      await load();
    } catch (err) {
      setDismissError((prev) => ({
        ...prev,
        [imp.id]: err instanceof Error ? err.message : 'Failed to dismiss.',
      }));
    } finally {
      setDismissingIds((prev) => {
        const next = new Set(prev);
        next.delete(imp.id);
        return next;
      });
    }
  };

  const handleConfirmUndo = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!undoTarget) return;
    if (!undoReason.trim()) { setUndoError('Enter a reason for undoing this.'); return; }
    setUndoing(true);
    setUndoError('');
    try {
      await undoEtransferImport(undoTarget.id, undoReason);
      setUndoTarget(null);
      setUndoReason('');
      await load();
    } catch (err) {
      setUndoError(err instanceof Error ? err.message : 'Failed to undo.');
    } finally {
      setUndoing(false);
    }
  };

  const handleMappingPlayerChange = async (mapping: EtransferSenderMapping, playerId: string) => {
    if (!playerId) return;
    setMappingError('');
    setMappingSavingIds((prev) => new Set(prev).add(mapping.id));
    try {
      await saveEtransferSenderMapping(mapping.senderEmail, mapping.senderName, playerId);
      setMappings((prev) => prev.map((m) => (m.id === mapping.id ? { ...m, playerId } : m)));
    } catch (err) {
      setMappingError(err instanceof Error ? err.message : 'Failed to update mapping.');
    } finally {
      setMappingSavingIds((prev) => {
        const next = new Set(prev);
        next.delete(mapping.id);
        return next;
      });
    }
  };

  const handleDeleteMapping = async (mapping: EtransferSenderMapping) => {
    setMappingError('');
    setMappingSavingIds((prev) => new Set(prev).add(mapping.id));
    try {
      await deleteEtransferSenderMapping(mapping.id);
      setMappings((prev) => prev.filter((m) => m.id !== mapping.id));
    } catch (err) {
      setMappingError(err instanceof Error ? err.message : 'Failed to remove mapping.');
    } finally {
      setMappingSavingIds((prev) => {
        const next = new Set(prev);
        next.delete(mapping.id);
        return next;
      });
    }
  };

  const sortedHistory = useMemo(
    () => [...history].sort((a, b) => (toJSDate(b.emailDate)?.getTime() ?? 0) - (toJSDate(a.emailDate)?.getTime() ?? 0)),
    [history]
  );
  const autoSettledHistory = useMemo(
    () => sortedHistory.filter((imp) => isAutoApplied(imp)),
    [sortedHistory]
  );
  const manualHistory = useMemo(
    () => sortedHistory.filter((imp) => !isAutoApplied(imp)),
    [sortedHistory]
  );

  // Group history rows sharing a batchId (i.e. approved together in one batch
  // review) back into one expandable entry, in the order each group's newest
  // item first appears in the (already date-desc) sorted list.
  const historyGroups = useMemo(() => {
    const groups = new Map<string, EtransferImport[]>();
    for (const imp of manualHistory) {
      const key = imp.batchId || `single:${imp.id}`;
      const list = groups.get(key);
      if (list) list.push(imp);
      else groups.set(key, [imp]);
    }
    return [...groups.entries()].map(([key, items]) => ({ key, items }));
  }, [manualHistory]);

  const [expandedBatches, setExpandedBatches] = useState<Set<string>>(new Set());
  const toggleBatch = (key: string) => {
    setExpandedBatches((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  };

  const renderHistoryRow = (imp: EtransferImport, opts?: { indented?: boolean }) => {
    const emailDate = toJSDate(imp.emailDate);
    return (
      <tr key={imp.id} className={opts?.indented ? 'table-active' : undefined}>
        <td className={opts?.indented ? 'ps-4' : undefined}>
          {emailDate ? format(emailDate, 'MMM d, yyyy') : '—'}
        </td>
        <td>
          {imp.senderName}
          {imp.referenceNumber && (
            <div className="text-muted small">Ref: {imp.referenceNumber}</div>
          )}
        </td>
        <td>{playerName(imp.matchedPlayerId)}</td>
        <td>{money(imp.appliedAmount ?? imp.amount)}</td>
        <td>{statusBadge(imp.status)}</td>
        <td className="text-muted small">
          {imp.status === 'rejected' && imp.rejectionReason}
          {imp.status === 'undone' && imp.undoneReason}
        </td>
        <td>
          {['applied', 'rejected', 'undone'].includes(imp.status) && (
            <Button
              size="sm"
              variant="outline-secondary"
              onClick={() => { setUndoTarget(imp); setUndoReason(''); setUndoError(''); }}
            >
              Undo
            </Button>
          )}
        </td>
      </tr>
    );
  };

  if (!isAdmin) {
    return (
      <Container className="py-4">
        <Alert variant="warning">You must be a club admin to view this page.</Alert>
      </Container>
    );
  }

  if (loading) {
    return (
      <Container className="py-4 text-center">
        <Spinner animation="border" />
      </Container>
    );
  }

  return (
    <Container className="py-4">
      <ToastContainer position="top-end" className="p-3 position-fixed" style={{ zIndex: 1080 }}>
        <Toast
          show={!!importToast}
          onClose={() => setImportToast(null)}
          bg="success"
          delay={10000}
          autohide
        >
          <Toast.Header>
            <strong className="me-auto">{importToast?.title}</strong>
          </Toast.Header>
          <Toast.Body className="text-white">{importToast?.body}</Toast.Body>
        </Toast>
      </ToastContainer>
      <h2>e-Transfer Import</h2>
      <p className="text-muted">
        Search Gmail for Interac e-Transfer notifications, review suggested player matches, and
        apply confirmed payments. Exact unpaid-session matches may be applied automatically.
      </p>
      <Card className="mb-3">
        <Card.Body>
          <div className="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-2">
          <p role="status" className="mb-0">
            {gmailConnected === true ? 'Gmail connected.' : gmailConnected === false
              ? 'Gmail not connected. Connect or reconnect to authorize access.'
              : 'Gmail connection status not confirmed.'}
            {waitingForConnection && ' Finish authorization and confirm the connection in your browser.'}
          </p>
          <details>
            <summary className="text-muted small">Manage Gmail connection</summary>
            <div className="d-flex flex-wrap gap-2 mt-2">
              <Button size="sm" variant="outline-secondary" onClick={() => { void checkConnection(true); }} disabled={connectionBusy || checkingConnection} aria-busy={checkingConnection}>
                {checkingConnection ? <><Spinner size="sm" animation="border" className="me-2" />Checking connection…</> : 'Check connection'}
              </Button>
              <Button size="sm" variant="outline-danger" onClick={handleDisconnect} disabled={connectionBusy || searching}>
                Disconnect Gmail
              </Button>
            </div>
          </details>
          </div>
          {gmailConnected === true && gmailEmailAddress && (
            <p className="small mb-2">Connected inbox: <strong>{gmailEmailAddress}</strong></p>
          )}
          {gmailConnected !== true && !authorizationUrl && (
            <Button variant="primary" onClick={handleConnect} disabled={connectionBusy || searching}>
              Connect Gmail
            </Button>
          )}
          {authorizationUrl && (
            <>
              <a className="btn btn-primary" href={authorizationUrl} target="_blank" rel="noopener noreferrer">Authorize Gmail in browser</a>
              <ol className="small mt-3 mb-0">
                <li>Authorize the Gmail inbox you want to scan.</li>
                <li>Sign into Badminton Ledger with this app account and confirm the destination club.</li>
                <li>Close the browser tab or sheet and return here. Your connection status updates automatically.</li>
              </ol>
            </>
          )}
          <p className="text-muted small mt-2 mb-0">
            {gmailConnected === true
              ? 'Ready to scan for e-Transfers. Review your scan options below before continuing.'
              : 'Connect once to authorize read-only Gmail access. Connecting does not scan or import payments.'}
          </p>
          {connectionError && <Alert variant="danger" className="mt-2 mb-0">{connectionError}</Alert>}
          {connectionCheckMessage && (
            <Alert variant={gmailConnected ? 'success' : 'info'} role="status" className="mt-2 mb-0">
              {connectionCheckMessage}
            </Alert>
          )}
        </Card.Body>
      </Card>

      <Card className="mb-3">
        <Card.Body className="d-flex flex-wrap align-items-end gap-3">
          <div className="d-flex flex-column align-items-start gap-2">
            <Button
              onClick={handleSearch}
              disabled={!!loadError || searching || connectionBusy || ignoreAboveAmount == null || (!customGmailQuery && !searchAfterDate)}
            >
              {searching ? <><Spinner size="sm" animation="border" className="me-2" />Scanning Gmail…</> : 'Scan connected Gmail'}
            </Button>
            <div className="d-flex align-items-center gap-1">
              <Form.Check
                id="etransfer-auto-settle"
                type="checkbox"
                label="Auto-settle exact amounts"
                checked={autoSettleExactAmounts}
                onChange={(e) => setAutoSettleExactAmounts(e.target.checked)}
              />
              <OverlayTrigger
                trigger="click"
                placement="bottom"
                rootClose
                overlay={(
                  <Popover id="etransfer-auto-settle-help" className="etransfer-auto-settle-help">
                    <Popover.Header as="h3">Auto-settle exact amounts</Popover.Header>
                    <Popover.Body>
                      When enabled, a new payment is applied automatically only when the payer is
                      confidently matched and the amount exactly covers all of that player's
                      reconciled unpaid sessions, or exactly equals their combined amount due
                      (unpaid sessions minus prepaid balance). If a player paid in several transfers, all of
                      their pending payments are settled together when their sum exactly covers
                      those sessions. Otherwise they stay pending for review. Turn this off to send
                      every new payment to review.
                    </Popover.Body>
                  </Popover>
                )}
              >
                <button
                  type="button"
                  className="etransfer-help-toggle"
                  aria-label="Explain auto-settle exact amounts"
                >
                  ?
                </button>
              </OverlayTrigger>
            </div>
          </div>
          <div className="etransfer-search-summary text-muted small">
            {customGmailQuery ? (
              <>
                Using custom Gmail query (search window overridden).
                <span className="etransfer-search-senders">Allowed senders: {senderAddresses.join(', ')}</span>
              </>
            ) : (
              <>
                Searching e-Transfers from:
                <span className="etransfer-search-senders">{senderAddresses.join(', ')}</span>
              </>
            )}
            <Link className="d-inline-block mt-1" to="/settings">Edit search defaults</Link>
          </div>
          <Form.Group controlId="etransfer-search-window">
            <Form.Label className="small mb-1">Search window</Form.Label>
            <Form.Select
              size="sm"
              value={searchWindowDays == null ? 'custom' : String(searchWindowDays)}
              onChange={(e) => {
                const value = e.target.value;
                if (value === 'custom') {
                  setSearchWindowDays(null);
                  setCustomSearchDate((prev) => prev || searchAfterDate);
                } else {
                  setSearchWindowDays(Number(value));
                }
              }}
              disabled={!!customGmailQuery}
            >
              {searchWindowOptions.map((preset) => (
                <option key={preset.days} value={preset.days}>{preset.label}</option>
              ))}
              <option value="custom">Custom date…</option>
            </Form.Select>
          </Form.Group>
          {searchWindowDays == null && (
            <Form.Group controlId="etransfer-search-after">
              <Form.Label className="small mb-1">Search emails after</Form.Label>
              <Form.Control
                type="date"
                size="sm"
                value={customSearchDate}
                onChange={(e) => setCustomSearchDate(e.target.value)}
                disabled={!!customGmailQuery}
              />
            </Form.Group>
          )}
          <Form.Group controlId="etransfer-ignore-above">
            <Form.Label className="small mb-1">Ignore amounts over</Form.Label>
            <div className="d-flex align-items-center gap-2">
              <span>$</span>
              <Form.Control
                type="number"
                size="sm"
                min={0}
                step={0.01}
                style={{ width: 100 }}
                value={ignoreAboveAmountInput}
                onChange={(e) => setIgnoreAboveAmountInput(e.target.value)}
                isInvalid={ignoreAboveAmount == null}
              />
            </div>
          </Form.Group>
        </Card.Body>
        {(searchMessage || searchError) && (
          <Card.Body className="pt-0">
            {searchMessage && <Alert variant="info" className="mb-0 py-2">{searchMessage}</Alert>}
            {searchError && <Alert variant="danger" className="mb-0 py-2">{searchError}</Alert>}
          </Card.Body>
        )}
      </Card>

      <DevMockEtransferPanel
        players={players}
        ignoreAboveAmount={ignoreAboveAmount}
        autoSettleExactAmounts={autoSettleExactAmounts}
        onImported={async (result, note) => {
          setSearchError('');
          const message = describeImportResult(result, ignoreAboveAmount ?? 0, 'mock e-Transfer(s)')
            + (note ? ` ${note}` : '');
          setSearchMessage(message);
          showImportToast(result);
          await load();
        }}
      />

      {loadError && <Alert variant="danger">{loadError}</Alert>}
      {batchMessage && <Alert variant="success">{batchMessage}</Alert>}
      {batchError && !batchPreview && <Alert variant="danger">{batchError}</Alert>}

      <Card className="mb-4">
        <Card.Header className="d-flex justify-content-between align-items-center">
          <span>Pending review ({pending.length})</span>
          {pending.length > 0 && (
            <Button
              size="sm"
              variant="success"
              onClick={() => handlePreviewBatch()}
              disabled={batchPreviewing || selectedCount === 0}
            >
              {batchPreviewing
                ? <Spinner size="sm" animation="border" />
                : `Review batch (${selectedCount})`}
            </Button>
          )}
        </Card.Header>
        <Card.Body className="p-0">
          {pending.length > 0 && (
            <p className="text-muted p-3 pb-0" id="remember-mapping-access">
              Remembering an email match also allows an account with that verified email
              to join this club as a member and link to the selected player on sign-in.
              Only remember email matches you trust. Name-only matches do not grant access.
            </p>
          )}
          {pending.length === 0 ? (
            <p className="text-muted p-3 mb-0">Nothing to review — search Gmail to find new e-Transfers.</p>
          ) : (
            <Table responsive hover className="mb-0 align-middle">
              <thead>
                <tr>
                  <th>
                    <Form.Check
                      aria-label="Select all matched imports"
                      checked={selectableCount > 0 && selectedCount === selectableCount}
                      onChange={(e) => {
                        const selected = e.target.checked;
                        setRowEdits((prev) => {
                          const next = { ...prev };
                          for (const imp of pending) {
                            const edit = next[imp.id] ?? initialRowEdit(imp);
                            next[imp.id] = { ...edit, selected: selected && !!edit.playerId };
                          }
                          return next;
                        });
                      }}
                    />
                  </th>
                  <th>Date</th>
                  <th>Sender</th>
                  <th>Memo</th>
                  <th>Matched player</th>
                  <th>Amount</th>
                  <th>Remember?</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {pending.map((imp) => {
                  const edit = rowEdits[imp.id] ?? initialRowEdit(imp);
                  const emailDate = toJSDate(imp.emailDate);
                  return (
                    <tr key={imp.id}>
                      <td>
                        <Form.Check
                          aria-label={`Include ${imp.senderName} in batch`}
                          checked={edit.selected}
                          disabled={!edit.playerId || batchApplying}
                          onChange={(e) => updateRowEdit(imp.id, { selected: e.target.checked })}
                        />
                      </td>
                      <td>{emailDate ? format(emailDate, 'MMM d, yyyy') : '—'}</td>
                      <td>
                        {imp.senderName}
                        {imp.matchSource === 'mapping' && (
                          <Badge bg="info" className="ms-2">remembered match</Badge>
                        )}
                      </td>
                      <td className="text-muted">
                        {imp.memo || '—'}
                        {imp.referenceNumber && (
                          <div className="small">Ref: {imp.referenceNumber}</div>
                        )}
                      </td>
                      <td>
                        <Form.Select
                          size="sm"
                          value={edit.playerId}
                          onChange={(e) => {
                            const playerId = e.target.value;
                            updateRowEdit(imp.id, {
                              playerId,
                              selected: !!playerId,
                              // Correcting the match away from what a saved mapping
                              // suggested should default to saving the correction,
                              // since the old remembered mapping was apparently wrong.
                              remember: playerId !== '' && playerId !== imp.matchedPlayerId
                                ? true
                                : edit.remember,
                            });
                          }}
                          disabled={batchApplying || batchPreviewing}
                        >
                          <option value="">— Select player —</option>
                          {players.map((p) => (
                            <option key={p.id} value={p.id}>{formatPlayerName(p)}</option>
                          ))}
                        </Form.Select>
                      </td>
                      <td>
                        <Form.Control
                          size="sm"
                          type="number"
                          step="0.01"
                          min="0"
                          style={{ width: 100 }}
                          value={edit.amount}
                          onChange={(e) => updateRowEdit(imp.id, { amount: e.target.value })}
                          disabled={batchApplying || batchPreviewing}
                        />
                      </td>
                      <td title={`Remember "${imp.senderName}" → this player for future imports`}>
                        <Form.Check
                          type="checkbox"
                          aria-label={`Remember "${imp.senderName}" → this player for future imports`}
                          aria-describedby="remember-mapping-access"
                          checked={edit.remember}
                          onChange={(e) => updateRowEdit(imp.id, { remember: e.target.checked })}
                          disabled={batchApplying || batchPreviewing}
                        />
                      </td>
                      <td className="text-nowrap">
                        <Button
                          size="sm"
                          variant="success"
                          className="me-2"
                          disabled={batchApplying || batchPreviewing}
                          onClick={() => handlePreviewBatch([imp])}
                        >
                          Approve
                        </Button>
                        <Button
                          size="sm"
                          variant="outline-danger"
                          disabled={batchApplying || batchPreviewing}
                          onClick={() => { setRejectTarget(imp); setRejectReason(''); setRejectError(''); }}
                        >
                          Reject
                        </Button>
                        <Button
                          size="sm"
                          variant="outline-secondary"
                          className="ms-2"
                          disabled={batchApplying || batchPreviewing || dismissingIds.has(imp.id)}
                          onClick={() => handleDismiss(imp)}
                          title="Ignore this time — it'll be picked up again on the next Gmail search"
                          aria-label={`Ignore ${imp.senderName} for now`}
                        >
                          {dismissingIds.has(imp.id) ? <Spinner size="sm" animation="border" /> : '×'}
                        </Button>
                        {applyError[imp.id] && (
                          <div className="text-danger small mt-1">{applyError[imp.id]}</div>
                        )}
                        {dismissError[imp.id] && (
                          <div className="text-danger small mt-1">{dismissError[imp.id]}</div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </Table>
          )}
        </Card.Body>
      </Card>

      <Card className="mb-4">
        <Card.Header>Auto-settled exact payments ({autoSettledHistory.length})</Card.Header>
        <Card.Body className="p-0">
          {autoSettledHistory.length === 0 ? (
            <p className="text-muted p-3 mb-0">No exact payments have been auto-settled yet.</p>
          ) : (
            <Table responsive hover className="mb-0 align-middle">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Sender</th>
                  <th>Player</th>
                  <th>Amount</th>
                  <th>Sessions settled</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {autoSettledHistory.map((imp) => {
                  const emailDate = toJSDate(imp.emailDate);
                  const settledCount = imp.autoSettledSessionIds?.length ?? 0;
                  return (
                    <tr key={imp.id}>
                      <td>{emailDate ? format(emailDate, 'MMM d, yyyy') : '—'}</td>
                      <td>{imp.senderName}</td>
                      <td>{playerName(imp.matchedPlayerId)}</td>
                      <td>{money(imp.appliedAmount ?? imp.amount)}</td>
                      <td>{settledCount}</td>
                      <td>
                        <Button
                          size="sm"
                          variant="outline-secondary"
                          onClick={() => { setUndoTarget(imp); setUndoReason(''); setUndoError(''); }}
                        >
                          Undo
                        </Button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </Table>
          )}
        </Card.Body>
      </Card>

      <Card>
        <Card.Header>Manually reviewed</Card.Header>
        <Card.Body className="p-0">
          {manualHistory.length === 0 ? (
            <p className="text-muted p-3 mb-0">No manually reviewed imports yet.</p>
          ) : (
            <Table responsive hover className="mb-0 align-middle">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Sender</th>
                  <th>Player</th>
                  <th>Amount</th>
                  <th>Status</th>
                  <th>Note</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {historyGroups.map(({ key, items }) => {
                  if (items.length === 1) {
                    return renderHistoryRow(items[0]);
                  }

                  const isExpanded = expandedBatches.has(key);
                  const totalAmount = items.reduce((sum, imp) => sum + (imp.appliedAmount ?? imp.amount), 0);
                  const senderCount = new Set(items.map((imp) => imp.senderName)).size;
                  const playerCount = new Set(items.map((imp) => imp.matchedPlayerId).filter(Boolean)).size;
                  const settledCount = items.reduce((sum, imp) => sum + (imp.autoSettledSessionIds?.length ?? 0), 0);
                  const approvedAt = items
                    .map((imp) => toJSDate(imp.reviewedAt))
                    .filter((d): d is Date => !!d)
                    .sort((a, b) => b.getTime() - a.getTime())[0];

                  return (
                    <React.Fragment key={key}>
                      <tr
                        className="table-light"
                        style={{ cursor: 'pointer' }}
                        onClick={() => toggleBatch(key)}
                      >
                        <td>{approvedAt ? format(approvedAt, 'MMM d, yyyy') : '—'}</td>
                        <td>{senderCount} sender{senderCount === 1 ? '' : 's'}</td>
                        <td>{playerCount} player{playerCount === 1 ? '' : 's'}</td>
                        <td>{money(totalAmount)}</td>
                        <td>
                          {/* Undoing an item takes it back to "pending" (not "undone") and
                              out of this history query entirely, so every import still
                              grouped under a batchId here is always still applied. */}
                          {statusBadge('applied')}
                        </td>
                        <td className="text-muted small">
                          {settledCount > 0 && `${settledCount} session${settledCount === 1 ? '' : 's'} settled`}
                        </td>
                        <td>
                          <Button
                            size="sm"
                            variant="outline-secondary"
                            onClick={(e) => { e.stopPropagation(); toggleBatch(key); }}
                          >
                            {isExpanded ? '▲ Hide' : `▼ ${items.length} e-transfers`}
                          </Button>
                        </td>
                      </tr>
                      {isExpanded && items.map((imp) => renderHistoryRow(imp, { indented: true }))}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </Table>
          )}
        </Card.Body>
      </Card>

      <Card className="mt-4">
        <Card.Header>Saved sender mappings</Card.Header>
        <Card.Body className="p-0">
          <p className="text-muted p-3 pb-0 mb-0">
            Remembered matches between a Gmail sender (their e-Transfer name/email, which may differ
            from their name in the app) and a player. Change the player or remove a mapping below —
            removing one just means that sender's next email will need to be matched again, either
            automatically by name or manually.
            {' '}Saving an email mapping also lets an account with that verified email automatically
            join this club as a member and link to the player on sign-in. Name-only mappings do not
            grant access. Removing or changing a mapping does not revoke an existing membership or player link.
            {' '}To revoke access and prevent rejoining, remove the email mapping as well as the membership.
          </p>
          {mappingError && <Alert variant="danger" className="mx-3 mt-3 mb-0 py-2">{mappingError}</Alert>}
          {mappings.length === 0 ? (
            <p className="text-muted p-3 mb-0">No saved mappings yet.</p>
          ) : (
            <Table responsive hover className="mb-0 align-middle">
              <thead>
                <tr>
                  <th>Gmail sender name</th>
                  <th>Gmail sender email</th>
                  <th>Mapped player</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {mappings.map((mapping) => (
                  <tr key={mapping.id}>
                    <td>{mapping.senderName}</td>
                    <td className="text-muted">{mapping.senderEmail || '—'}</td>
                    <td>
                      <Form.Select
                        size="sm"
                        value={mapping.playerId}
                        disabled={mappingSavingIds.has(mapping.id)}
                        onChange={(e) => handleMappingPlayerChange(mapping, e.target.value)}
                        style={{ maxWidth: 220 }}
                      >
                        {players.map((p) => (
                          <option key={p.id} value={p.id}>{formatPlayerName(p)}</option>
                        ))}
                      </Form.Select>
                    </td>
                    <td>
                      <Button
                        size="sm"
                        variant="outline-danger"
                        disabled={mappingSavingIds.has(mapping.id)}
                        onClick={() => handleDeleteMapping(mapping)}
                      >
                        {mappingSavingIds.has(mapping.id) ? <Spinner size="sm" animation="border" /> : 'Remove'}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </Card.Body>
      </Card>

      <Modal
        show={!!batchPreview}
        onHide={() => { if (!batchApplying) setBatchPreview(null); }}
        size="lg"
        centered
      >
        <Modal.Header closeButton>
          <Modal.Title>Review e-Transfer batch</Modal.Title>
        </Modal.Header>
        <Modal.Body>
          {batchPreview && (
            <>
              <p>
                Confirm the player and amount for every transfer. Covered unpaid sessions will be
                settled from each player's balance in oldest-to-newest order.
              </p>
              <h6>Transfers to approve</h6>
              <Table responsive size="sm">
                <thead>
                  <tr><th>Sender</th><th>Player</th><th>Amount</th></tr>
                </thead>
                <tbody>
                  {batchPreview.approvals.map((approval) => (
                    <tr key={approval.importId}>
                      <td>{approval.senderName}</td>
                      <td>{playerName(approval.playerId)}</td>
                      <td>{money(approval.amount)}</td>
                    </tr>
                  ))}
                </tbody>
              </Table>

              <h6>Sessions to settle from balance</h6>
              {batchPreview.settlements.length === 0 ? (
                <p className="text-muted">
                  No owed session is fully covered by the resulting balance
                  {Object.keys(batchPreview.endingBalances).length === 1 ? '' : 's'} below.
                </p>
              ) : (
                <Table responsive size="sm">
                  <thead>
                    <tr><th>Date</th><th>Player</th><th>Cost</th></tr>
                  </thead>
                  <tbody>
                    {batchPreview.settlements.map((settlement) => (
                      <tr key={`${settlement.sessionId}-${settlement.playerId}`}>
                        <td>{format(settlement.sessionDate, 'MMM d, yyyy')}</td>
                        <td>{playerName(settlement.playerId)}</td>
                        <td>{money(settlement.cost)}</td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
              )}
              {batchPreview.blockingSessions.length > 0 && (
                <p className="text-muted small mb-0">
                  {batchPreview.blockingSessions.map((blocking) => (
                    <span key={`${blocking.sessionId}-${blocking.playerId}`} className="d-block">
                      Note: {playerName(blocking.playerId)}'s oldest remaining unpaid session —
                      {' '}{money(blocking.cost)} on {format(blocking.sessionDate, 'MMM d, yyyy')} — isn't
                      fully covered by the resulting balance of {money(blocking.availableBalance)}, so it
                      (and any newer unpaid sessions) will stay unsettled even if one of them is smaller.
                    </span>
                  ))}
                </p>
              )}
              <p className="text-muted small mb-0">
                Resulting balance{Object.keys(batchPreview.endingBalances).length === 1 ? '' : 's'}:{' '}
                {Object.entries(batchPreview.endingBalances)
                  .map(([playerId, balance]) => `${playerName(playerId)}: ${money(balance)}`)
                  .join(', ')}
              </p>
              {batchError && <Alert variant="danger" className="mb-0 mt-2">{batchError}</Alert>}
            </>
          )}
        </Modal.Body>
        <Modal.Footer>
          <Button variant="secondary" onClick={() => setBatchPreview(null)} disabled={batchApplying}>
            Cancel
          </Button>
          <Button variant="success" onClick={handleApproveBatch} disabled={batchApplying}>
            {batchApplying
              ? <><Spinner size="sm" animation="border" className="me-2" />Approving…</>
              : `Approve batch (${batchPreview?.approvals.length ?? 0})`}
          </Button>
        </Modal.Footer>
      </Modal>

      <Modal show={!!rejectTarget} onHide={() => { if (!rejecting) setRejectTarget(null); }} centered>
        <Modal.Header closeButton>
          <Modal.Title>Reject e-Transfer import</Modal.Title>
        </Modal.Header>
        <Form onSubmit={handleConfirmReject}>
          <Modal.Body>
            {rejectTarget && (
              <p className="text-muted">
                This email ({money(rejectTarget.amount)} from {rejectTarget.senderName}) will be marked
                rejected. No balance is changed.
              </p>
            )}
            <Form.Group className="mb-3" controlId="etransfer-reject-reason">
              <Form.Label>Reason <span className="text-danger">*</span></Form.Label>
              <Form.Control
                as="textarea"
                rows={2}
                placeholder="e.g. not a club payment"
                value={rejectReason}
                onChange={(e) => setRejectReason(e.target.value)}
                disabled={rejecting}
                autoFocus
              />
              <div className="mt-2">
                <Button
                  size="sm"
                  variant="outline-secondary"
                  type="button"
                  disabled={rejecting}
                  onClick={() => setRejectReason('Not badminton')}
                >
                  Not badminton
                </Button>
              </div>
            </Form.Group>
            {rejectError && <Alert variant="danger" className="py-2 mb-0">{rejectError}</Alert>}
          </Modal.Body>
          <Modal.Footer>
            <Button variant="secondary" onClick={() => setRejectTarget(null)} disabled={rejecting}>Cancel</Button>
            <Button variant="danger" type="submit" disabled={rejecting}>
              {rejecting ? <Spinner size="sm" animation="border" /> : 'Reject'}
            </Button>
          </Modal.Footer>
        </Form>
      </Modal>

      <Modal show={!!undoTarget} onHide={() => { if (!undoing) setUndoTarget(null); }} centered>
        <Modal.Header closeButton>
          <Modal.Title>Undo e-Transfer import</Modal.Title>
        </Modal.Header>
        <Form onSubmit={handleConfirmUndo}>
          <Modal.Body>
            {undoTarget && (
              <p className="text-muted">
                {undoTarget.status === 'applied'
                  ? `${money(undoTarget.appliedAmount ?? undoTarget.amount)} will be reversed from ${playerName(undoTarget.matchedPlayerId)}'s balance. `
                  : 'No player balance will be changed. '}
                The import will return to pending review. The player suggestion will be matched
                again. The original decision and ledger entries are kept for the audit record.
              </p>
            )}
            <Form.Group className="mb-3" controlId="etransfer-undo-reason">
              <Form.Label>Reason for undoing this <span className="text-danger">*</span></Form.Label>
              <Form.Control
                as="textarea"
                rows={2}
                placeholder="e.g. wrong player matched"
                value={undoReason}
                onChange={(e) => setUndoReason(e.target.value)}
                disabled={undoing}
                autoFocus
              />
            </Form.Group>
            {undoError && <Alert variant="danger" className="py-2 mb-0">{undoError}</Alert>}
          </Modal.Body>
          <Modal.Footer>
            <Button variant="secondary" onClick={() => setUndoTarget(null)} disabled={undoing}>Cancel</Button>
            <Button variant="warning" type="submit" disabled={undoing}>
              {undoing ? <Spinner size="sm" animation="border" /> : 'Undo'}
            </Button>
          </Modal.Footer>
        </Form>
      </Modal>
    </Container>
  );
}
