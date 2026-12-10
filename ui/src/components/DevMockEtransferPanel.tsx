import React, { useState } from 'react';
import { Alert, Badge, Button, Card, Form, Spinner, Table } from 'react-bootstrap';
import {
  formatPlayerName,
  importMockEtransferEmails,
  type MockEtransferInput,
} from '../services/firebase';
import { isDevToolsEnabled } from '../utils/devTools';
import { getAmountDue } from '../utils/amountDue';
import type { Player } from '../types';

interface Props {
  players: Player[];
  ignoreAboveAmount: number | null;
  autoSettleExactAmounts: boolean;
  onImported: () => Promise<void> | void;
}

const EMPTY_DRAFT = { playerId: '', senderName: '', senderEmail: '', amount: '', memo: '' };

/**
 * DEV ONLY: queue fake autodeposit emails and run them through the real import
 * pipeline, so matching and auto-settle can be tested without sending money.
 */
export default function DevMockEtransferPanel({
  players, ignoreAboveAmount, autoSettleExactAmounts, onImported,
}: Props) {
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  const [queue, setQueue] = useState<MockEtransferInput[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  if (!isDevToolsEnabled()) return null;

  const pickPlayer = (playerId: string) => {
    const player = players.find((p) => p.id === playerId);
    setDraft((prev) => ({
      ...prev,
      playerId,
      senderName: player ? formatPlayerName(player) : prev.senderName,
      senderEmail: player ? player.email ?? '' : prev.senderEmail,
      amount: player && getAmountDue(player) > 0 ? getAmountDue(player).toFixed(2) : prev.amount,
    }));
  };

  const draftPlayer = players.find((p) => p.id === draft.playerId);
  const draftAmount = Number(draft.amount);
  const draftValid = !!draft.senderName.trim() && Number.isFinite(draftAmount) && draftAmount > 0;

  const addToQueue = () => {
    if (!draftValid) return;
    setQueue((prev) => [...prev, {
      senderName: draft.senderName.trim(),
      senderEmail: draft.senderEmail.trim() || null,
      amount: Math.round(draftAmount * 100) / 100,
      memo: draft.memo.trim() || null,
    }]);
    setDraft((prev) => ({ ...prev, amount: '', memo: '' }));
    setMessage('');
    setError('');
  };

  const importQueue = async () => {
    if (queue.length === 0 || ignoreAboveAmount == null) return;
    setBusy(true);
    setMessage('');
    setError('');
    try {
      const nameOnly = queue.filter((mock) => !mock.senderEmail).length;
      const { created, autoSettled, ignored } = await importMockEtransferEmails(
        queue, ignoreAboveAmount, autoSettleExactAmounts
      );
      setMessage(
        `Imported ${created} mock e-Transfer${created === 1 ? '' : 's'}`
        + ` — ${autoSettled} auto-settled, ${created - autoSettled} pending`
        + `${ignored > 0 ? `, ${ignored} ignored (over the limit)` : ''}.`
        + (nameOnly > 0 && created > autoSettled
          ? ` ${nameOnly} had no sender email, so they matched by name only and always need review`
            + ' unless a saved payer mapping exists.'
          : '')
      );
      setQueue([]);
      await onImported();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to import mock e-Transfers.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="mb-3 border-warning" data-testid="dev-mock-etransfers">
      <Card.Header className="d-flex align-items-center gap-2">
        <Badge bg="warning" text="dark">DEV ONLY</Badge>
        <span>Mock e-Transfers</span>
      </Card.Header>
      <Card.Body>
        <p className="small text-muted mb-2">
          Adds fake autodeposit emails as if a Gmail scan found them. They use the same
          matching, the auto-settle setting above, and the &ldquo;Ignore amounts over&rdquo;
          limit. Queue several and import them together to test a debt paid in parts.
          Auto-settle needs a sender email (or a saved payer mapping); a blank email is a
          name-only match that always stays pending for review.
        </p>
        <div className="d-flex flex-wrap align-items-end gap-2 mb-2">
          <Form.Group controlId="dev-mock-player">
            <Form.Label className="small mb-1">Fill from player</Form.Label>
            <Form.Select size="sm" value={draft.playerId} onChange={(e) => pickPlayer(e.target.value)}>
              <option value="">—</option>
              {players.map((p) => (
                <option key={p.id} value={p.id}>{formatPlayerName(p)}</option>
              ))}
            </Form.Select>
          </Form.Group>
          <Form.Group controlId="dev-mock-sender-name">
            <Form.Label className="small mb-1">Sender name</Form.Label>
            <Form.Control
              size="sm"
              value={draft.senderName}
              onChange={(e) => setDraft((prev) => ({ ...prev, senderName: e.target.value }))}
            />
          </Form.Group>
          <Form.Group controlId="dev-mock-sender-email">
            <Form.Label className="small mb-1">Sender email</Form.Label>
            <Form.Control
              size="sm"
              type="email"
              placeholder="blank = name only"
              value={draft.senderEmail}
              onChange={(e) => setDraft((prev) => ({ ...prev, senderEmail: e.target.value }))}
            />
          </Form.Group>
          <Form.Group controlId="dev-mock-amount">
            <Form.Label className="small mb-1">Amount</Form.Label>
            <Form.Control
              size="sm"
              type="number"
              min={0.01}
              step={0.01}
              style={{ width: 100 }}
              value={draft.amount}
              onChange={(e) => setDraft((prev) => ({ ...prev, amount: e.target.value }))}
            />
          </Form.Group>
          <Form.Group controlId="dev-mock-memo">
            <Form.Label className="small mb-1">Memo</Form.Label>
            <Form.Control
              size="sm"
              value={draft.memo}
              onChange={(e) => setDraft((prev) => ({ ...prev, memo: e.target.value }))}
            />
          </Form.Group>
          <Button size="sm" variant="outline-secondary" onClick={addToQueue} disabled={!draftValid}>
            Add to batch
          </Button>
        </div>
        {draftPlayer && !draftPlayer.email && !draft.senderEmail.trim() && (
          <Alert variant="warning" className="py-1 px-2 small mb-2">
            {formatPlayerName(draftPlayer)} has no email on file, so this mock is name-only and
            won&rsquo;t auto-settle. Type any sender email to test auto-settle.
          </Alert>
        )}
        {queue.length > 0 && (
          <Table size="sm" className="mb-2">
            <thead>
              <tr><th>Sender</th><th>Email</th><th>Amount</th><th>Memo</th><th /></tr>
            </thead>
            <tbody>
              {queue.map((mock, i) => (
                <tr key={i}>
                  <td>{mock.senderName}</td>
                  <td>
                    {mock.senderEmail ?? (
                      <Badge bg="secondary" title="Name-only matches always need review">
                        name only · needs review
                      </Badge>
                    )}
                  </td>
                  <td>${mock.amount.toFixed(2)}</td>
                  <td>{mock.memo}</td>
                  <td className="text-end">
                    <Button
                      size="sm"
                      variant="link"
                      className="p-0"
                      aria-label={`Remove mock ${i + 1}`}
                      onClick={() => setQueue((prev) => prev.filter((_, j) => j !== i))}
                    >
                      Remove
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
        <Button
          size="sm"
          variant="warning"
          onClick={importQueue}
          disabled={busy || queue.length === 0 || ignoreAboveAmount == null}
        >
          {busy
            ? <><Spinner size="sm" animation="border" className="me-2" />Importing…</>
            : `Import ${queue.length} mock e-Transfer${queue.length === 1 ? '' : 's'}`}
        </Button>
        {message && <Alert variant="info" className="mt-2 mb-0 py-2">{message}</Alert>}
        {error && <Alert variant="danger" className="mt-2 mb-0 py-2">{error}</Alert>}
      </Card.Body>
    </Card>
  );
}
