import assert from 'node:assert/strict';
import test from 'node:test';
import { newAddress, saveDraft, removeAddress, makeDefault, draftError, walletProfileAccess } from './walletProfile.ts';

test('membership overrides advertised support and older hosts need an update', () => {
  const capabilities = ['wallet-profile-v1'];
  assert.equal(walletProfileAccess(true, capabilities), 'hidden');
  assert.equal(walletProfileAccess(false, ['payments-v1']), 'update');
  assert.equal(walletProfileAccess(false, capabilities), 'open');
});

const contact = { name: 'Example', email: '', phone: '' };
const draft = { ...newAddress(contact), label: 'Test', line1: 'Example', city: 'Example', country: 'ca', postalCode: 'A1A 1A1' };
const profile = { revision: 7, contact, addresses: [{ ...draft, id: 'a' }, { ...draft, id: 'b' }], defaultAddressId: 'a' };

test('adding leaves ID assignment to the host and preserves the reviewed revision and default', () => {
  const next = saveDraft(profile, draft);
  assert.deepEqual(next, { ...profile, addresses: [...profile.addresses, { ...draft, id: '', country: 'CA' }] });
  assert.equal(profile.addresses.length, 2);
});

test('editing contact and recipient separately preserves address identity and order', () => {
  const next = saveDraft(saveDraft(profile, { ...contact, name: 'Other' }), { ...profile.addresses[1], name: 'Recipient' });
  assert.equal(next.contact.name, 'Other');
  assert.deepEqual(next.addresses.map(a => [a.id, a.name]), [['a', 'Example'], ['b', 'Recipient']]);
});

test('removal preserves a surviving default and clears the last one', () => {
  const next = makeDefault(profile, 'b');
  assert.equal(removeAddress(next, 'a').defaultAddressId, 'b');
  assert.equal(removeAddress(next, 'b').defaultAddressId, 'a');
  assert.equal(removeAddress(removeAddress(next, 'b'), 'a').defaultAddressId, null);
});

test('rejects malformed country codes before saving', () => {
  assert.equal(draftError(draft), '');
  for (const country of ['', '1A', 'USA', 'ß', 'ZZ']) assert.ok(draftError({ ...draft, country }));
});
