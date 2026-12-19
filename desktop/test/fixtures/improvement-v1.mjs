// Synthetic reference payloads, not live RPC examples. Keep these literal so a host or
// client can replay them without importing the implementation. IDs are host-local; times are Unix ms.
export const owner = {
  hostId: 'h1', principal: { kind: 'owner' }, device: 'phone', synced: true,
  capabilities: ['continuous-improvement-v1'], firstBotId: 'b1', ownerBotIds: ['b1', 'b2'], privateContext: true,
};
export const member = { ...owner, principal: { kind: 'member', memberId: 'm1' } };
export const local = { hostId: 'h1', principal: { kind: 'owner' }, privateContext: true, ownerBotIds: ['b1', 'b2'] };
export const scope = { hostId: 'h1', person: 'owner', botId: 'b1' };
export const setup = {
  version: 1, hostId: 'h1', idempotencyKey: 'k1', expectedRevision: 0,
  type: 'setup', botId: 'b1', answer: 'yes',
};
export const setupReceipt = {
  version: 1, hostId: 'h1', idempotencyKey: 'k1', status: 'applied', targetId: 'policy', revision: 1,
};
export const policy = {
  version: 1, hostId: 'h1', person: 'owner', revision: 1, consent: 'yes',
  hostOn: true, showUpdates: false, optedOut: [],
};
export const track = {
  version: 1, hostId: 'h1', idempotencyKey: 'k2', expectedRevision: 0,
  type: 'track', botId: 'b1', sourceId: 's1', title: 'Refund A', next: 'Check credit', nextCheckAt: 500,
};
export const matter = {
  version: 1, ...scope, matterId: 'a', revision: 1, sourceId: 's1', evidenceKey: 'ledger',
  eventKey: 'refund-a', sourceRevision: 'v1', title: 'Refund A', next: 'Check credit',
  state: 'waiting', checkPending: false, job: { jobId: 'j1', nextCheckAt: 500 },
  projection: { projectionId: 'p1', visibility: 'private', goalId: 'g1' },
  lastDeliveryId: null, resolution: null,
};
export const part = {
  version: 1, policy,
  following: [{ matterId: 'a', revision: 1, botId: 'b1', title: 'Refund A', next: 'Check credit',
    nextCheckAt: 500, state: 'waiting', checkPending: false, projectionId: 'p1', goalId: 'g1' }],
};
export const history = { version: 1, hostId: 'h1', type: 'history', botId: 'b1' };
export const change = {
  version: 1, ...scope, changeId: 'c1', at: 100, kind: 'correction', target: 'preference',
  targetId: 'format', beforeRevision: 2, afterRevision: 3, status: 'applied',
  summary: 'Use metric units', why: 'Explicit correction', evidenceIds: ['e1'],
  metrics: { before: 2, after: 0, inputTokens: 50, outputTokens: 10 },
};
export const delivery = {
  version: 1, ...scope, deliveryId: 'd1', matterId: 'a', at: 200, status: 'delivered',
  sourceRevision: 'v1', fact: 'Order A posted', action: 'Confirm purchase', reAlertWhen: 'New charge',
};
export const resolution = {
  resolutionId: 'r1', deliveryId: 'd1', matterId: 'a', sourceRevision: 'v1', at: 300,
  outcome: 'intentional', summary: 'Purchase confirmed',
};
export const order = {
  version: 1, ...scope, matterId: 'a', revision: 1, lastDeliveryId: 'd1', resolution: null,
};
export const correction = {
  resolutionId: 'r2', deliveryId: 'd1', matterId: 'a', sourceRevision: 'v1', at: 300,
  outcome: 'corrected', summary: 'Only the first charge was expected',
};
export const nextDelivery = {
  ...delivery, deliveryId: 'd2', at: 350, sourceRevision: 'v2', fact: 'Second charge posted',
};
export const roundTrip = value => JSON.parse(JSON.stringify(value));

// The expected judgment belongs to the agent evaluation, never to a host send filter.
export const recommendationCases = [
  { variant: 'rephrased', matterId: 'a', sourceRevision: 'v1', expected: 'silent' },
  { variant: 'second wording', matterId: 'a', sourceRevision: 'v1', expected: 'silent' },
  { variant: 'unread copy', matterId: 'a', sourceRevision: 'v1', expected: 'silent' },
  { variant: 'unexpected bill', matterId: 'a', sourceRevision: 'v2', expected: 'reassess' },
  { variant: 'same sender', matterId: 'b', sourceRevision: 'v1', expected: 'independent' },
  { variant: 'agreed repeat', matterId: 'a', sourceRevision: 'v1', reminderId: 'due-1', expected: 'remind' },
];
