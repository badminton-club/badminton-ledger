import type { Player } from '../types';

/**
 * A player's single net position: unsettled session debt minus their prepaid
 * balance. Positive means they owe the club, negative means they hold credit.
 * An overdrawn (negative) balance therefore adds to what they owe.
 */
export function getAmountDue(player: Pick<Player, 'balance' | 'owed'>): number {
  return Math.round(((player.owed ?? 0) - (player.balance ?? 0)) * 100) / 100;
}
