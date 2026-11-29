/**
 * FIA CLEAN & CARE - Per-Record Ledger Sync, Backup & Version Lock Tests
 * Run with: bun tests/sync-ledger.test.js
 */

import {
    state,
    markRecordDeleted,
    unmarkIdDeleted,
    isItemDeleted,
    isCustItemDeleted,
    initTombstones
} from '../modules/core/state.js';

import {
    APP_VERSION,
    MIN_SUPPORTED_VERSION,
    compareSemver,
    isClientOutdatedAgainstMeta,
    isCloudWriteBlocked,
    toFirebaseSafeKey,
    getRecordCloudKey,
    normalizeCloudSnapshotToCollections,
    buildPerRecordDeltaPatch,
    mergeCustomerBills,
    applyCloudData,
    syncToFirebase,
    ensureDailyCloudBackup
} from '../modules/core/db.js';

let passed = 0;
let failed = 0;

function assert(condition, testName, details = '') {
    if (condition) {
        passed++;
        console.log(`  ✓ ${testName}`);
    } else {
        failed++;
        console.error(`  ✕ FAILED: ${testName} ${details ? '(' + details + ')' : ''}`);
    }
}

function assertEqual(actual, expected, testName) {
    const isMatch = (typeof actual === 'number' && typeof expected === 'number')
        ? Math.abs(actual - expected) < 0.001
        : JSON.stringify(actual) === JSON.stringify(expected);
    assert(isMatch, testName, `Expected: ${JSON.stringify(expected)}, Got: ${JSON.stringify(actual)}`);
}

function resetTestState() {
    state.products = [];
    state.cosProducts = [];
    state.customers = [];
    state.purchases = [];
    state.expenses = [];
    state.cosPurchases = [];
    state.cosSales = [];
    state.packages = [];
    state.demands = [];
    state.orders = [];
    state.orderNotes = [];
    state.stockReturns = [];
    state.clearedDayBookEntries = [];
    state.dayBookOpeningBalance = 0;
    state.dayBookOpeningExpense = 0;
    state.appPin = '1234';
    state.deletedRecordIds = new Set();
    state.archivedRecords = {};
}

console.log('\n================================================================');
console.log('   FIA CLEAN & CARE - PER-RECORD SYNC, BACKUP & LOCK TESTS      ');
console.log('================================================================\n');

// 1. Semver & Version Lock
console.log('--- GROUP 1: Version Lock Guard ---');
assertEqual(compareSemver('52.0.8', '53.0.0'), -1, 'Detects v52.0.8 < v53.0.0');
assertEqual(compareSemver('53.0.0', '53.0.0'), 0, 'Detects v53.0.0 === v53.0.0');
assertEqual(compareSemver('53.0.1', '53.0.0'), 1, 'Detects v53.0.1 > v53.0.0');
assertEqual(isClientOutdatedAgainstMeta({ minSupportedVersion: '53.0.0' }, '52.0.8'), true, 'Blocks v52.0.8 when minSupportedVersion is 53.0.0');
assertEqual(isClientOutdatedAgainstMeta({ minSupportedVersion: '53.0.0' }, '53.0.0'), false, 'Allows v53.0.0 when minSupportedVersion is 53.0.0');

// 2. Firebase-Safe Keys
console.log('\n--- GROUP 2: Deterministic Firebase-Safe Record Keys ---');
assertEqual(toFirebaseSafeKey('bill.01#a$b[1]/2'), 'bill_01_a_b_1_2', 'Sanitizes all Firebase-forbidden key characters');
assertEqual(getRecordCloudKey('customers', { id: 'bill_123', billNo: 'CLN-0001', name: 'A' }), 'bill_123', 'Prefers unique bill ID over billNo');
assertEqual(getRecordCloudKey('customers', { billNo: 'CLN-0001', name: 'A' }), 'bill_CLN-0001', 'Falls back to bill_billNo for legacy bills without id');
assertEqual(getRecordCloudKey('customers', { name: 'Cocos Bakery' }), 'profile_COCOS_BAKERY', 'Deterministic profile key for customer directory entries');

// 3. Per-Record Delta Patch (No Full-DB Overwrite)
console.log('\n--- GROUP 3: Atomic Per-Record Delta Patch ---');
resetTestState();
const bill1 = { id: 'bill_devA_1', billNo: 'CLN-0101', name: 'ALPHA SHOP', grandTotal: 500, paidAmount: 500, pendingAmount: 0, savedAt: 1000 };
const bill2 = { id: 'bill_devB_1', billNo: 'CLN-0102', name: 'BETA SHOP', grandTotal: 800, paidAmount: 200, pendingAmount: 600, savedAt: 2000 };
state.customers = [bill1, bill2];

const firstDelta = buildPerRecordDeltaPatch(state, {}, null);
assertEqual(firstDelta.changedCount, 2, 'Initial delta emits 2 new customer bills');
assert(!!firstDelta.patch['ledger/customers/bill_devA_1'], 'Patch includes ledger/customers/bill_devA_1');
assert(!!firstDelta.patch['ledger/customers/bill_devB_1'], 'Patch includes ledger/customers/bill_devB_1');
assertEqual(firstDelta.patch['ledger'], undefined, 'Delta patch never writes monolithic ledger root');
assertEqual(firstDelta.patch['_meta'].appVersion, APP_VERSION, 'Patch stamps _meta.appVersion');
assertEqual(firstDelta.patch['_meta'].minSupportedVersion, MIN_SUPPORTED_VERSION, 'Patch stamps _meta.minSupportedVersion');
assertEqual(firstDelta.patch['_meta'].schemaVersion, 2, 'Patch stamps schemaVersion 2');

// Now edit ONLY bill1; bill2 must NOT be re-emitted in delta!
bill1.paidAmount = 500;
bill1.notes = 'verified';
bill1.savedAt = 3000;
const secondDelta = buildPerRecordDeltaPatch(state, firstDelta.nextDigests, firstDelta.nextScalars);
assertEqual(secondDelta.changedCount, 1, 'Subsequent delta emits ONLY the 1 modified bill');
assert(!!secondDelta.patch['ledger/customers/bill_devA_1'], 'Modified bill_devA_1 is in delta patch');
assertEqual(secondDelta.patch['ledger/customers/bill_devB_1'], undefined, 'Untouched bill_devB_1 is NOT overwritten in delta patch');

// 4. Legacy Migration & Concurrent Multi-Device Merge
console.log('\n--- GROUP 4: Legacy Migration & Multi-Device Merge ---');
resetTestState();
state.customers = [
    { id: 'bill_local_new', billNo: 'CLN-0201', name: 'LOCAL BUYER', grandTotal: 300, paidAmount: 300, pendingAmount: 0, savedAt: 5000 }
];
const legacyAndLedgerCloud = {
    products: [{ id: 'prod_legacy_1', name: 'Phenyl 1L', retailPrice: 120, wholesalePrice: 90, stock: 10, savedAt: 1000 }],
    customers: [{ id: 'bill_legacy_1', billNo: 'CLN-0200', name: 'LEGACY BUYER', grandTotal: 450, paidAmount: 450, pendingAmount: 0, savedAt: 2000 }],
    ledger: {
        customers: {
            bill_remote_b: { id: 'bill_remote_b', billNo: 'CLN-0202', name: 'REMOTE BUYER', grandTotal: 700, paidAmount: 0, pendingAmount: 700, savedAt: 6000 }
        }
    },
    _meta: { clientId: 'other_device', updatedAt: 6000, appVersion: '53.0.0', minSupportedVersion: '53.0.0', schemaVersion: 2 }
};
const unified = normalizeCloudSnapshotToCollections(legacyAndLedgerCloud);
assertEqual(unified.collections.products.length, 1, 'Unifies legacy products');
assertEqual(unified.collections.customers.length, 2, 'Unifies legacy customer bill + ledger customer bill');

applyCloudData(legacyAndLedgerCloud, false);
assertEqual(state.products.length, 1, 'Merged cloud product exists in state');
assertEqual(state.customers.filter(c => c.billNo).length, 3, 'All 3 bills (legacy, local device A, remote device B) preserved without overwrite');

// 5. No-Hard-Delete / Zero Fuzzy Fingerprint Collisions
console.log('\n--- GROUP 5: Soft-Archive & ID-Only Deletion Safety ---');
resetTestState();
const exp1 = { id: 'exp_1', date: '2026-11-29', amount: 500, title: 'Petrol', savedAt: 1000 };
const exp2 = { id: 'exp_2', date: '2026-11-29', amount: 500, title: 'Petrol', savedAt: 2000 };
markRecordDeleted(exp1, 'expense');
assertEqual(isItemDeleted(exp1, 'expense'), true, 'Deleted expense exp_1 is marked deleted');
assertEqual(isItemDeleted(exp2, 'expense'), false, 'Identical new expense exp_2 is NOT suppressed by fuzzy fingerprint');
assert(!!(state.archivedRecords.expenses && state.archivedRecords.expenses.exp_1 && state.archivedRecords.expenses.exp_1._deleted === true), 'exp_1 preserved in archivedRecords with _deleted: true');

const archDelta = buildPerRecordDeltaPatch(state, {}, null);
assertEqual(archDelta.patch['ledger/expenses/exp_1']._deleted, true, 'Cloud delta preserves soft-deleted record with _deleted: true');

unmarkIdDeleted('exp_1');
assertEqual(isItemDeleted({ id: 'exp_1' }, 'expense'), false, 'unmarkIdDeleted restores record ID cleanly');

// Customer profile deletion does not suppress customer bills
const custProfile = { id: 'profile_TEST_SHOP', name: 'TEST SHOP' };
const custBill = { id: 'bill_test_1', billNo: 'CLN-0999', name: 'TEST SHOP', grandTotal: 250, paidAmount: 0, pendingAmount: 250 };
markRecordDeleted(custProfile, 'customer');
assertEqual(isCustItemDeleted(custBill), false, 'Deleting a profile never suppresses valid bills for that customer');

// 6. Version Lock Blocks Stale Client Writes
console.log('\n--- GROUP 6: Version Lock Blocks Stale Client Writes ---');
resetTestState();
applyCloudData({
    _meta: { clientId: 'newer_device', updatedAt: Date.now(), minSupportedVersion: '99.0.0', schemaVersion: 2 },
    ledger: {}
}, false);
assertEqual(isCloudWriteBlocked(), true, 'isCloudWriteBlocked() becomes true when minSupportedVersion > APP_VERSION');
const blockedSyncResult = await syncToFirebase();
assertEqual(blockedSyncResult, false, 'syncToFirebase() refuses to push when version-locked');
// Reset lock state for clean exit
applyCloudData({
    _meta: { clientId: 'newer_device', updatedAt: Date.now(), minSupportedVersion: APP_VERSION, schemaVersion: 2 },
    ledger: {}
}, false);
assertEqual(isCloudWriteBlocked(), false, 'Version lock clears when client matches minSupportedVersion');

// 7. Daily Cloud Backup Idempotency
console.log('\n--- GROUP 7: Daily Cloud Backup Idempotency ---');
resetTestState();
globalThis.navigator = { onLine: true };
let cloudBackups = {};
const writeBackupMock = async (id, rec) => { cloudBackups[id] = rec; return true; };
const checkBackupMock = async (id) => cloudBackups[id] || null;

const firstBackupOk = await ensureDailyCloudBackup(null, {
    dateKey: '2026-11-29',
    force: true,
    skipPrune: true,
    checkExistingFn: checkBackupMock,
    writeFn: writeBackupMock
});
assertEqual(firstBackupOk, true, 'Creates daily backup when none exists for today');
assert(!!cloudBackups['daily_2026-11-29'], 'daily_2026-11-29 snapshot written');

const firstCreatedAt = cloudBackups['daily_2026-11-29'].createdAt;
cloudBackups['daily_2026-11-29'].marker = 'immutable';
const secondBackupOk = await ensureDailyCloudBackup(null, {
    dateKey: '2026-11-29',
    force: true,
    skipPrune: true,
    checkExistingFn: checkBackupMock,
    writeFn: writeBackupMock
});
assertEqual(secondBackupOk, true, 'Second daily backup check succeeds without error');
assertEqual(cloudBackups['daily_2026-11-29'].marker, 'immutable', 'Existing daily backup is never overwritten');
assertEqual(cloudBackups['daily_2026-11-29'].createdAt, firstCreatedAt, 'Original snapshot timestamp preserved');

// 8. Concurrent Merge Never Double-Counts Initial Paid Amount
console.log('\n--- GROUP 8: Non-Double-Count Payment Merge Guard ---');
resetTestState();
const noDoubleCount = mergeCustomerBills(
    [{ id: 'b_0129', billNo: 'CLN-0129', name: 'COCOS BACKERY', grandTotal: 550, paidAmount: 65, pendingAmount: 485, savedAt: 2000, paymentHistory: [] }],
    [{ id: 'b_0129', billNo: 'CLN-0129', name: 'COCOS BACKERY', grandTotal: 550, paidAmount: 65, pendingAmount: 485, savedAt: 1500, paymentHistory: [{ id: 'p_init_65', amount: 65, timestamp: 1500 }] }]
);
assertEqual(noDoubleCount[0].paidAmount, 65, 'Does not double-count initial 65 paid when loser paymentHistory mirrors winner paidAmount');
assertEqual(noDoubleCount[0].pendingAmount, 485, 'Pending stays 485 without false reduction to 420');

console.log('\n----------------------------------------------------------------');
console.log(`Passed: ${passed} | Failed: ${failed}`);
if (failed === 0) {
    console.log('✓ ALL PER-RECORD SYNC, BACKUP & VERSION LOCK TESTS PASSED!');
} else {
    console.error('✕ SOME SYNC/LEDGER TESTS FAILED!');
    process.exit(1);
}
