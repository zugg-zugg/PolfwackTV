/** Counts only votes from people still in the channel. */
export function tally(voters: string[], listeners: string[], ratio: number) {
  const votes = voters.filter((id) => listeners.includes(id)).length;
  const needed = Math.max(1, Math.ceil(listeners.length * ratio));
  return { votes, needed, passed: votes >= needed };
}
