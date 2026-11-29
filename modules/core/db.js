/**
 * FIA CLEAN & CARE - Per-Record Atomic Firebase Sync, Backup & Version Lock Engine
 */

import {
    state,
    myFiaClientId,
    sanitizeTombstoneKey,
    markIdDeleted,
    isItemDeleted,
    isCustItemDeleted,
    isRecordDeleted,
    isBareBillNo,
    saveLocalStateSafely,
    createAutomaticLocalBackup,
    archiveSoftDeletedRecord,
    normalizeLoadedProducts,
    normalizeCustomerRecords,
    normalizePurchases
} from './state.js';
import { round2, normalizeBillRecord } from './accounting-engine.js';

export const APP_VERSION = '53.0.1';
export const MIN_SUPPORTED_VERSION = '53.0.1';

export const LEDGER_COLLECTIONS = [
    'products',
    'cosProducts',
    'customers',
    'purchases',
    'expenses',
    'cosPurchases',
    'cosSales',
    'packages',
    'demands',
    'orders',
    'orderNotes',
    'stockReturns'
];

const COLLECTION_TO_TYPE = {
    products: 'product',
    cosProducts: 'cosProduct',
    customers: 'customer',
    purchases: 'purchase',
    expenses: 'expense',
    cosPurchases: 'cosPurchase',
    cosSales: 'cosSale',
    packages: 'package',
    demands: 'demand',
    orders: 'order',
    orderNotes: 'orderNote',
    stockReturns: 'stockReturn'
};

export let lastLocalCloudUpdatedAt = 0;
export let hasCompletedInitialCloudSync = false;
export let hasSettledInitialPull = false;

let isCloudWriteBlockedByVersion = false;
let hasPromptedVersionUpgrade = false;
let isCreatingDailyBackup = false;
let hasEnsuredPreMigrationBackup = false;
let lastKnownCloudData = null;
let lastCloudLedgerDigests = {};
let lastCloudScalarSnapshot = null;

export function isCloudWriteBlocked() {
    return isCloudWriteBlockedByVersion === true;
}

export function compareSemver(a, b) {
    const pa = String(a || '0.0.0').replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
    const pb = String(b || '0.0.0').replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
    const len = Math.max(pa.length, pb.length, 3);
    for (let i = 0; i < len; i++) {
        const va = pa[i] || 0;
        const vb = pb[i] || 0;
        if (va > vb) return 1;
        if (va < vb) return -1;
    }
    return 0;
}

export function isClientOutdatedAgainstMeta(meta, currentVer = APP_VERSION) {
    if (!meta || !meta.minSupportedVersion) return false;
    return compareSemver(currentVer, meta.minSupportedVersion) < 0;
}

export function toFirebaseSafeKey(rawKey) {
    const cleaned = String(rawKey || '')
        .trim()
        .replace(/[.#$\[\]/\s]+/g, '_')
        .replace(/^_+|_+$/g, '');
    return cleaned || ('rec_' + Date.now());
}

export function getRecordCloudKey(collection, item) {
    if (!item || typeof item !== 'object') return '';
    if (collection === 'customers') {
        if (item.id) return toFirebaseSafeKey(item.id);
        if (item.billNo) return toFirebaseSafeKey('bill_' + String(item.billNo).trim());
        if (item.name) return toFirebaseSafeKey('profile_' + String(item.name).trim().toUpperCase());
        return '';
    }
    if (collection === 'cosSales') {
        if (item.id) return toFirebaseSafeKey(item.id);
        if (item.billNo) return toFirebaseSafeKey('cossale_' + String(item.billNo).trim());
        return '';
    }
    if (item.id) return toFirebaseSafeKey(item.id);
    if (item.orderNo) return toFirebaseSafeKey('ord_' + String(item.orderNo).trim());
    if (item.name) return toFirebaseSafeKey(collection + '_' + String(item.name).trim().toLowerCase());
    return '';
}

function sanitizeForFirebase(obj) {
    if (obj === undefined) return null;
    try {
        return JSON.parse(JSON.stringify(obj));
    } catch (e) {
        return obj;
    }
}

export function computeRecordDigest(record) {
    if (!record || typeof record !== 'object') return '';
    try {
        const clone = {};
        Object.keys(record).sort().forEach(k => {
            if (record[k] !== undefined) clone[k] = record[k];
        });
        return JSON.stringify(clone);
    } catch (e) {
        return String(record.savedAt || record.updatedAt || record.createdAt || '');
    }
}

function getLocalDateKey() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
}

export function ensureFirebaseAuth() {
    if (typeof window === 'undefined' || !window.FB_AUTH) return Promise.resolve(null);
    if (window.FB_AUTH.currentUser) return Promise.resolve(window.FB_AUTH.currentUser);
    if (typeof window.ensureFirebaseAuth === 'function') {
        return window.ensureFirebaseAuth();
    }
    const persistence = (window.firebase && firebase.auth && firebase.auth.Auth && firebase.auth.Auth.Persistence)
        ? window.FB_AUTH.setPersistence(firebase.auth.Auth.Persistence.LOCAL).catch(() => {})
        : Promise.resolve();
    return persistence.then(() => {
        if (window.FB_AUTH.currentUser) return window.FB_AUTH.currentUser;
        return window.FB_AUTH.signInAnonymously().then(c => c.user).catch(() => null);
    });
}

async function getFirebaseAuthToken() {
    try {
        const user = await (ensureFirebaseAuth ? ensureFirebaseAuth().catch(() => null) : Promise.resolve(null));
        if (user && typeof user.getIdToken === 'function') {
            return await user.getIdToken();
        }
    } catch (e) {}
    return null;
}

export function updateSyncStatus(connected, customText) {
    if (typeof document === 'undefined') return;
    const el = document.getElementById('syncStatus');
    const syncBadge = document.getElementById('dashboardSyncBadge');
    const bottomBanner = document.getElementById('offlinePwaBanner');

    const isAuthReq = (customText || '').includes('Auth') || (customText || '').includes('Security');
    const isUpdateReq = (customText || '').includes('Update Required');

    if (bottomBanner) {
        if (connected === true || (connected === false && navigator.onLine && (isAuthReq || isUpdateReq))) {
            bottomBanner.classList.add('hidden');
        } else if (!connected && !navigator.onLine) {
            bottomBanner.classList.remove('hidden');
        } else {
            bottomBanner.classList.add('hidden');
        }
    }

    if (el) {
        if (connected === true) {
            const text = customText || 'Cloud Data Synchronized';
            el.innerHTML = `<span class="w-2 h-2 rounded-full bg-emerald-500 shrink-0"></span> ${text}`;
            el.className = 'inline-flex items-center gap-1.5 text-[11px] font-bold text-emerald-800 bg-emerald-50 px-2.5 py-1 rounded-full border border-emerald-300 shadow-xs whitespace-nowrap min-w-0 transition-colors cursor-pointer hover:bg-emerald-100';
            el.title = 'Cloud Synced. Tap to re-sync immediately.';
        } else if (connected === false) {
            const text = customText || 'Working under offline mode';
            const dotColor = (isAuthReq || isUpdateReq) ? 'bg-amber-500' : 'bg-rose-500';
            const textColor = (isAuthReq || isUpdateReq) ? 'text-amber-800 bg-amber-50 border-amber-300 hover:bg-amber-100' : 'text-rose-800 bg-rose-50 border-rose-300 hover:bg-rose-100';
            el.innerHTML = `<span class="w-2 h-2 rounded-full ${dotColor} shrink-0 animate-pulse"></span> ${text}`;
            el.className = `inline-flex items-center gap-1.5 text-[11px] font-bold ${textColor} px-2.5 py-1 rounded-full border shadow-xs whitespace-nowrap min-w-0 transition-colors cursor-pointer`;
            el.title = isUpdateReq
                ? 'A newer locked version is required before syncing. Tap to update.'
                : (isAuthReq ? 'Authentication required. Tap to open Settings.' : 'Offline mode. Tap to retry connection.');
        } else {
            const text = customText || 'Connecting to Cloud Database...';
            el.innerHTML = `<span class="w-2 h-2 rounded-full bg-amber-500 shrink-0 animate-pulse"></span> ${text}`;
            el.className = 'inline-flex items-center gap-1.5 text-[11px] font-bold text-amber-800 bg-amber-50 px-2.5 py-1 rounded-full border border-amber-300 shadow-xs whitespace-nowrap min-w-0 transition-colors cursor-pointer hover:bg-amber-100';
            el.title = 'Connecting. Tap to re-sync.';
        }
    }

    if (syncBadge) {
        if (connected === true) {
            syncBadge.innerHTML = '<span class="w-1.5 h-1.5 rounded-full bg-emerald-400"></span> Direct Sync Active';
            syncBadge.className = 'mt-1 inline-flex items-center gap-1.5 text-[10px] font-bold text-emerald-300 bg-emerald-950/60 border border-emerald-800/60 px-2.5 py-1.5 rounded-full';
        } else if (connected === false) {
            if (isUpdateReq) {
                syncBadge.innerHTML = '<span class="w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse"></span> Update Required';
                syncBadge.className = 'mt-1 inline-flex items-center gap-1.5 text-[10px] font-bold text-amber-300 bg-amber-950/50 border border-amber-800/60 px-2.5 py-1.5 rounded-full cursor-pointer';
            } else if (isAuthReq) {
                syncBadge.innerHTML = '<span class="w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse"></span> Auth Required';
                syncBadge.className = 'mt-1 inline-flex items-center gap-1.5 text-[10px] font-bold text-amber-300 bg-amber-950/50 border border-amber-800/60 px-2.5 py-1.5 rounded-full cursor-pointer';
            } else {
                syncBadge.innerHTML = '<span class="w-1.5 h-1.5 rounded-full bg-rose-400"></span> Offline Mode';
                syncBadge.className = 'mt-1 inline-flex items-center gap-1.5 text-[10px] font-bold text-rose-300 bg-rose-950/40 border border-rose-800/50 px-2.5 py-1.5 rounded-full';
            }
        } else {
            syncBadge.innerHTML = '<span class="w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse"></span> Connecting...';
            syncBadge.className = 'mt-1 inline-flex items-center gap-1.5 text-[10px] font-bold text-amber-300 bg-amber-950/40 border border-amber-800/50 px-2.5 py-1.5 rounded-full';
        }
    }
}

export function ensureStableTransactionIds() {
    const stamp = Date.now();
    (state.products || []).forEach((p, idx) => {
        if (!p) return;
        if (!p.id) p.id = 'prod_' + (stamp + idx);
        if (!p.savedAt) p.savedAt = stamp + idx;
    });
    (state.cosProducts || []).forEach((p, idx) => {
        if (!p) return;
        if (!p.id) p.id = 'cp_' + (stamp + idx);
        if (!p.savedAt) p.savedAt = stamp + idx;
    });
    (state.packages || []).forEach((p, idx) => {
        if (!p) return;
        if (!p.id) p.id = 'pkg_' + (stamp + idx);
        if (!p.savedAt) p.savedAt = stamp + idx;
    });
    (state.customers || []).forEach((c, idx) => {
        if (!c) return;
        if (!c.id) {
            if (c.billNo) {
                c.id = 'bill_' + String(c.billNo).trim();
            } else if (c.name) {
                c.id = 'profile_' + toFirebaseSafeKey(String(c.name).trim().toUpperCase());
            } else {
                c.id = 'cust_' + (stamp + idx);
            }
        }
        if (!c.savedAt) c.savedAt = stamp + idx;
    });
    (state.purchases || []).forEach((p, idx) => {
        if (!p) return;
        if (!p.id) p.id = 'purch_' + (stamp + idx);
        if (!p.savedAt) p.savedAt = stamp + idx;
    });
    (state.expenses || []).forEach((e, idx) => {
        if (!e) return;
        if (!e.id) e.id = 'exp_' + (stamp + idx);
        if (!e.savedAt) e.savedAt = stamp + idx;
    });
    (state.cosPurchases || []).forEach((p, idx) => {
        if (!p) return;
        if (!p.id) p.id = 'cospurch_' + (stamp + idx);
        if (!p.savedAt) p.savedAt = stamp + idx;
    });
    (state.cosSales || []).forEach((s, idx) => {
        if (!s) return;
        if (!s.id) {
            s.id = s.billNo ? ('cossale_' + String(s.billNo).trim()) : ('cossale_' + (stamp + idx));
        }
        if (!s.savedAt) s.savedAt = stamp + idx;
    });
    (state.stockReturns || []).forEach((r, idx) => {
        if (!r) return;
        if (!r.id) r.id = 'ret_' + (stamp + idx);
        if (!r.savedAt) r.savedAt = stamp + idx;
    });
    (state.demands || []).forEach((d, idx) => {
        if (!d) return;
        if (!d.id) d.id = 'dem_' + (stamp + idx);
        if (!d.savedAt) d.savedAt = stamp + idx;
    });
    (state.orders || []).forEach((o, idx) => {
        if (!o) return;
        if (!o.id) o.id = 'ord_' + (stamp + idx);
        if (!o.savedAt) o.savedAt = stamp + idx;
    });
    (state.orderNotes || []).forEach((n, idx) => {
        if (!n) return;
        if (!n.id) n.id = 'note_' + (stamp + idx);
        if (!n.savedAt) n.savedAt = stamp + idx;
    });
}

function mergeProductRecords(base, incoming) {
    if (!base) return incoming;
    if (!incoming) return base;
    const baseTime = Number(base.savedAt || base.updatedAt || base.createdAt || 0);
    const incTime = Number(incoming.savedAt || incoming.updatedAt || incoming.createdAt || 0);
    const primary = incTime >= baseTime ? incoming : base;
    const secondary = incTime >= baseTime ? base : incoming;

    const merged = { ...secondary, ...primary };
    merged.id = primary.id || secondary.id;

    const pW = parseFloat(primary.wholesalePrice);
    const sW = parseFloat(secondary.wholesalePrice);
    if ((!Number.isFinite(pW) || pW <= 0) && Number.isFinite(sW) && sW > 0) {
        merged.wholesalePrice = sW;
    }

    const pR = parseFloat(primary.retailPrice || primary.salePrice);
    const sR = parseFloat(secondary.retailPrice || secondary.salePrice);
    if ((!Number.isFinite(pR) || pR <= 0) && Number.isFinite(sR) && sR > 0) {
        merged.retailPrice = sR;
    }

    const pC = parseFloat(primary.costPrice || primary.price1);
    const sC = parseFloat(secondary.costPrice || secondary.price1);
    if ((!Number.isFinite(pC) || pC <= 0) && Number.isFinite(sC) && sC > 0) {
        merged.costPrice = sC;
    }

    if (Array.isArray(primary.variants) || Array.isArray(secondary.variants)) {
        const primVars = Array.isArray(primary.variants) ? primary.variants : [];
        const secVars = Array.isArray(secondary.variants) ? secondary.variants : [];
        const varMap = new Map();

        secVars.forEach(v => {
            if (!v) return;
            const vk = String(v.id || v.name || '').trim();
            if (vk) varMap.set(vk, { ...v });
        });

        primVars.forEach(v => {
            if (!v) return;
            const vk = String(v.id || v.name || '').trim();
            if (!vk) return;
            const existingVar = varMap.get(vk);
            if (!existingVar) {
                varMap.set(vk, { ...v });
            } else {
                const mergedVar = { ...existingVar, ...v };
                const vW = parseFloat(v.wholesalePrice || v.costPrice);
                const eVW = parseFloat(existingVar.wholesalePrice || existingVar.costPrice);
                if ((!Number.isFinite(vW) || vW <= 0) && Number.isFinite(eVW) && eVW > 0) {
                    mergedVar.wholesalePrice = eVW;
                    mergedVar.costPrice = eVW;
                }
                const vR = parseFloat(v.retailPrice || v.salePrice);
                const eVR = parseFloat(existingVar.retailPrice || existingVar.salePrice);
                if ((!Number.isFinite(vR) || vR <= 0) && Number.isFinite(eVR) && eVR > 0) {
                    mergedVar.retailPrice = eVR;
                    mergedVar.salePrice = eVR;
                }
                varMap.set(vk, mergedVar);
            }
        });

        merged.variants = Array.from(varMap.values());
    }

    return merged;
}

export function mergeInventoryProducts(localList, cloudList) {
    const map = new Map();
    const nameToId = new Map();
    const rawCloud = Array.isArray(cloudList) ? cloudList : Object.values(cloudList || {});
    rawCloud.forEach(item => {
        if (!item || isRecordDeleted(null, item)) return;
        const idKey = String(item.id || '').trim();
        const nameKey = String(item.name || '').trim().toLowerCase();
        if (idKey) {
            map.set(idKey, item);
            if (nameKey) nameToId.set(nameKey, idKey);
        } else if (nameKey) {
            map.set(nameKey, item);
        }
    });

    const rawLocal = Array.isArray(localList) ? localList : Object.values(localList || {});
    rawLocal.forEach(item => {
        if (!item || isRecordDeleted(null, item)) return;
        const idKey = String(item.id || '').trim();
        const nameKey = String(item.name || '').trim().toLowerCase();

        let targetKey = idKey;
        let existing = idKey ? map.get(idKey) : null;
        if (!existing && nameKey && nameToId.has(nameKey)) {
            targetKey = nameToId.get(nameKey);
            existing = map.get(targetKey);
        }
        if (!existing && nameKey && map.has(nameKey)) {
            targetKey = nameKey;
            existing = map.get(targetKey);
        }

        if (!existing) {
            const key = idKey || nameKey;
            if (key) {
                map.set(key, item);
                if (nameKey) nameToId.set(nameKey, key);
            }
        } else {
            const merged = mergeProductRecords(existing, item);
            map.set(targetKey, merged);
        }
    });

    return Array.from(map.values());
}

export function mergeCollection(localList, cloudList, idField = 'id') {
    const map = new Map();
    const rawCloud = Array.isArray(cloudList) ? cloudList : Object.values(cloudList || {});
    rawCloud.forEach(item => {
        if (!item || isRecordDeleted(null, item)) return;
        const key = String(item[idField] || item.billNo || item.id || '').trim();
        if (key) map.set(key, item);
    });
    const rawLocal = Array.isArray(localList) ? localList : Object.values(localList || {});
    rawLocal.forEach(item => {
        if (!item || isRecordDeleted(null, item)) return;
        const key = String(item[idField] || item.billNo || item.id || '').trim();
        if (!key) return;
        if (!map.has(key)) {
            map.set(key, item);
        } else {
            const existing = map.get(key);
            const localTime = Number(item.savedAt || item.updatedAt || item.createdAt || 0);
            const cloudTime = Number(existing.savedAt || existing.updatedAt || existing.createdAt || 0);
            if (localTime >= cloudTime) {
                map.set(key, { ...existing, ...item });
            }
        }
    });
    return Array.from(map.values());
}

function mergeBillWithConcurrentPayments(winner, loser) {
    const merged = { ...loser, ...winner };
    if (merged.isCancelled || merged.status === 'cancelled') return merged;
    const winHist = Array.isArray(winner.paymentHistory) ? [...winner.paymentHistory] : [];
    const loseHist = Array.isArray(loser.paymentHistory) ? loser.paymentHistory : [];

    if (loseHist.length > 0) {
        const winNorm = normalizeBillRecord(winner);
        const loseNorm = normalizeBillRecord(loser);
        // If winner has no paymentHistory entries and loser's total paidAmount does not exceed winner's,
        // loseHist represents the same already-counted initial/prior payment rather than a new concurrent payment.
        const loserOnlyMirrorsWinnerPaid = winHist.length === 0 && loseNorm.paidAmount <= winNorm.paidAmount + 0.001;
        if (!loserOnlyMirrorsWinnerPaid) {
            const winIds = new Set(winHist.map(p => p && p.id).filter(Boolean));
            const resetAt = Number(winner._editedPaymentResetAt || 0);
            let addedAmount = 0;
            loseHist.forEach(p => {
                if (!p || !p.id || winIds.has(p.id)) return;
                const note = String(p.note || '');
                if (note.includes('via Bill #')) return;
                const pTime = Number(p.timestamp || 0);
                if (resetAt > 0 && pTime <= resetAt) return;
                winHist.push(p);
                winIds.add(p.id);
                addedAmount = round2(addedAmount + Number(p.amount || 0));
            });
            if (addedAmount > 0.001) {
                const norm = normalizeBillRecord(merged);
                const newPaid = Math.min(norm.collectibleTotal, round2(norm.paidAmount + addedAmount));
                const newPending = Math.max(0, round2(norm.collectibleTotal - newPaid));
                merged.paidAmount = newPaid;
                merged.paid = newPaid;
                merged.pendingAmount = newPending;
                merged.balance = newPending;
                merged.totalReceived = Math.max(Number(merged.totalReceived || 0), round2(newPaid + Number(merged.previousDueSettled || 0)));
                merged.paymentHistory = winHist;
                merged.savedAt = Math.max(Number(winner.savedAt || 0), Number(loser.savedAt || 0), Date.now());
            }
        }
    }
    return merged;
}

export function mergeCustomerBills(localList, cloudList) {
    const profileMap = new Map();
    const billMap = new Map();

    const processItem = (c) => {
        if (!c || isCustItemDeleted(c)) return;
        if (c.name) c.name = String(c.name).trim().toUpperCase();

        if (c.billNo) {
            const billId = String(c.id || ('bill_' + c.billNo)).trim().toLowerCase();
            if (!billMap.has(billId)) {
                billMap.set(billId, { ...c, id: c.id || ('bill_' + c.billNo) });
            } else {
                const existing = billMap.get(billId);
                const incomingTime = Number(c.savedAt || c.createdAt || 0);
                const existingTime = Number(existing.savedAt || existing.createdAt || 0);
                if (incomingTime >= existingTime) {
                    const merged = mergeBillWithConcurrentPayments(c, existing);
                    merged.phone = c.phone || existing.phone || '';
                    billMap.set(billId, merged);
                } else {
                    const merged = mergeBillWithConcurrentPayments(existing, c);
                    if (!merged.phone && c.phone) merged.phone = c.phone;
                    billMap.set(billId, merged);
                }
            }
        } else {
            const upperName = String(c.name || '').trim().toUpperCase();
            if (!upperName) return;
            if (!profileMap.has(upperName)) {
                profileMap.set(upperName, c);
            } else {
                const existing = profileMap.get(upperName);
                const incomingTime = Number(c.savedAt || c.createdAt || 0);
                const existingTime = Number(existing.savedAt || existing.createdAt || 0);
                if (incomingTime >= existingTime) {
                    profileMap.set(upperName, { ...existing, ...c, phone: c.phone || existing.phone || '' });
                } else if (!existing.phone && c.phone) {
                    existing.phone = c.phone;
                }
            }
        }
    };

    const rawCloud = Array.isArray(cloudList) ? cloudList : Object.values(cloudList || {});
    rawCloud.forEach(c => processItem(c));

    const rawLocal = Array.isArray(localList) ? localList : Object.values(localList || {});
    rawLocal.forEach(c => processItem(c));

    const bills = Array.from(billMap.values());
    let maxNum = 0;
    bills.forEach(b => {
        const m = String(b.billNo || '').match(/(\d+)$/);
        if (m) maxNum = Math.max(maxNum, parseInt(m[1], 10));
    });

    const billNoMap = new Map();
    bills.forEach(b => {
        const bNo = String(b.billNo || '').trim().toUpperCase();
        if (!billNoMap.has(bNo)) {
            billNoMap.set(bNo, b);
        } else {
            const existing = billNoMap.get(bNo);
            const tIncoming = Number(b.savedAt || b.createdAt || 0);
            const tExisting = Number(existing.savedAt || existing.createdAt || 0);
            const newer = tIncoming >= tExisting ? b : existing;
            maxNum++;
            const newBillNo = 'CLN-' + String(maxNum).padStart(4, '0');
            newer.billNo = newBillNo;
            billNoMap.set(newBillNo, newer);
        }
    });

    return [...Array.from(profileMap.values()), ...Array.from(billMap.values())];
}

export function mergeCosSales(localList, cloudList) {
    const saleMap = new Map();

    const processItem = (s) => {
        if (!s || isCustItemDeleted(s) || isRecordDeleted('cosSale', s)) return;
        const saleId = String(s.id || ('cossale_' + s.billNo)).trim().toLowerCase();
        if (!saleMap.has(saleId)) {
            saleMap.set(saleId, { ...s, id: s.id || ('cossale_' + s.billNo) });
        } else {
            const existing = saleMap.get(saleId);
            const incomingTime = Number(s.savedAt || s.createdAt || 0);
            const existingTime = Number(existing.savedAt || existing.createdAt || 0);
            if (incomingTime >= existingTime) {
                saleMap.set(saleId, mergeBillWithConcurrentPayments(s, existing));
            } else {
                saleMap.set(saleId, mergeBillWithConcurrentPayments(existing, s));
            }
        }
    };

    const rawCloud = Array.isArray(cloudList) ? cloudList : Object.values(cloudList || {});
    rawCloud.forEach(s => processItem(s));

    const rawLocal = Array.isArray(localList) ? localList : Object.values(localList || {});
    rawLocal.forEach(s => processItem(s));

    const sales = Array.from(saleMap.values());
    let maxNum = 0;
    sales.forEach(s => {
        const m = String(s.billNo || '').match(/(\d+)$/);
        if (m) maxNum = Math.max(maxNum, parseInt(m[1], 10));
    });

    const billNoMap = new Map();
    sales.forEach(s => {
        const bNo = String(s.billNo || '').trim().toUpperCase();
        if (!billNoMap.has(bNo)) {
            billNoMap.set(bNo, s);
        } else {
            const existing = billNoMap.get(bNo);
            const tIncoming = Number(s.savedAt || s.createdAt || 0);
            const tExisting = Number(existing.savedAt || existing.createdAt || 0);
            const newer = tIncoming >= tExisting ? s : existing;
            maxNum++;
            const newBillNo = 'COS-' + String(maxNum).padStart(4, '0');
            newer.billNo = newBillNo;
            billNoMap.set(newBillNo, newer);
        }
    });

    return Array.from(saleMap.values());
}

/**
 * Unifies legacy top-level arrays (fia_data[col]) and new per-record maps (fia_data/ledger[col])
 * into clean per-collection record lists plus extracted ledger digests & archived deleted items.
 */
export function normalizeCloudSnapshotToCollections(rawData) {
    const result = {
        collections: {},
        ledgerDigests: {},
        archivedByCollection: {},
        hasLegacyCollections: false,
        hasLedgerNode: !!(rawData && rawData.ledger && typeof rawData.ledger === 'object')
    };

    if (!rawData || typeof rawData !== 'object') {
        LEDGER_COLLECTIONS.forEach(col => {
            result.collections[col] = [];
            result.ledgerDigests[col] = {};
            result.archivedByCollection[col] = {};
        });
        return result;
    }

    const ledgerRoot = (rawData.ledger && typeof rawData.ledger === 'object') ? rawData.ledger : {};

    LEDGER_COLLECTIONS.forEach(col => {
        const byKey = new Map();
        const digests = {};
        const archived = {};

        const ingestSource = (source, isFromLedger) => {
            if (!source) return;
            const entries = Array.isArray(source)
                ? source.map(v => [getRecordCloudKey(col, v), v])
                : Object.entries(source);
            entries.forEach(([mapKey, item]) => {
                if (!item || typeof item !== 'object') return;
                const safeKey = getRecordCloudKey(col, item) || toFirebaseSafeKey(mapKey);
                if (!safeKey) return;
                if (isFromLedger) {
                    digests[safeKey] = computeRecordDigest(item);
                }
                const prev = byKey.get(safeKey);
                if (!prev) {
                    byKey.set(safeKey, item);
                } else {
                    const tNew = Number(item.deletedAt || item.savedAt || item.updatedAt || item.createdAt || 0);
                    const tOld = Number(prev.deletedAt || prev.savedAt || prev.updatedAt || prev.createdAt || 0);
                    if (tNew > tOld || (tNew === tOld && isFromLedger)) {
                        byKey.set(safeKey, item);
                    }
                }
            });
        };

        if (rawData[col]) {
            const legacyRaw = Array.isArray(rawData[col]) ? rawData[col] : Object.values(rawData[col] || {});
            if (legacyRaw.length > 0) result.hasLegacyCollections = true;
            ingestSource(rawData[col], false);
        }
        if (ledgerRoot[col]) {
            ingestSource(ledgerRoot[col], true);
        }

        const activeList = [];
        byKey.forEach((item, safeKey) => {
            if (item._deleted === true) {
                archived[safeKey] = item;
            } else {
                activeList.push(item);
            }
        });

        result.collections[col] = activeList;
        result.ledgerDigests[col] = digests;
        result.archivedByCollection[col] = archived;
    });

    return result;
}

export function detectLocalUnsynced(localState, cloudData) {
    if (!cloudData) return true;
    const normalized = normalizeCloudSnapshotToCollections(cloudData);
    const cols = normalized.collections;

    const cloudProducts = cols.products || [];
    const cloudProdMap = new Map();
    cloudProducts.forEach(p => {
        if (!p) return;
        if (p.id) cloudProdMap.set(String(p.id).trim(), p);
        if (p.name) cloudProdMap.set('named_' + String(p.name).trim().toLowerCase(), p);
    });
    for (const lp of (localState.products || [])) {
        if (!lp || isItemDeleted(lp)) continue;
        const cp = (lp.id && cloudProdMap.get(String(lp.id).trim())) || (lp.name && cloudProdMap.get('named_' + String(lp.name).trim().toLowerCase()));
        if (!cp) return true;
        if (Number(lp.savedAt || 0) > Number(cp.savedAt || 0)) return true;
    }

    const cloudCos = cols.cosProducts || [];
    const cloudCosMap = new Map();
    cloudCos.forEach(p => {
        if (!p) return;
        if (p.id) cloudCosMap.set(String(p.id).trim(), p);
        if (p.name) cloudCosMap.set('named_' + String(p.name).trim().toLowerCase(), p);
    });
    for (const lp of (localState.cosProducts || [])) {
        if (!lp || isItemDeleted(lp)) continue;
        const cp = (lp.id && cloudCosMap.get(String(lp.id).trim())) || (lp.name && cloudCosMap.get('named_' + String(lp.name).trim().toLowerCase()));
        if (!cp) return true;
        if (Number(lp.savedAt || 0) > Number(cp.savedAt || 0)) return true;
    }

    const cloudPkgs = cols.packages || [];
    const cloudPkgMap = new Map();
    cloudPkgs.forEach(p => {
        if (!p) return;
        if (p.id) cloudPkgMap.set(String(p.id).trim(), p);
        if (p.name) cloudPkgMap.set('named_' + String(p.name).trim().toLowerCase(), p);
    });
    for (const lp of (localState.packages || [])) {
        if (!lp || isItemDeleted(lp)) continue;
        const cp = (lp.id && cloudPkgMap.get(String(lp.id).trim())) || (lp.name && cloudPkgMap.get('named_' + String(lp.name).trim().toLowerCase()));
        if (!cp) return true;
        if (Number(lp.savedAt || 0) > Number(cp.savedAt || 0)) return true;
    }

    const cloudCusts = cols.customers || [];
    const cloudCustMap = new Map();
    cloudCusts.forEach(c => {
        if (!c) return;
        if (c.id) cloudCustMap.set(String(c.id).trim().toLowerCase(), c);
        if (c.billNo) cloudCustMap.set('b_' + String(c.billNo).trim().toUpperCase(), c);
        if (!c.billNo && c.name) cloudCustMap.set('p_' + String(c.name).trim().toUpperCase(), c);
    });
    for (const lc of (localState.customers || [])) {
        if (!lc || isCustItemDeleted(lc)) continue;
        const cc = (lc.id && cloudCustMap.get(String(lc.id).trim().toLowerCase())) ||
                   (lc.billNo && cloudCustMap.get('b_' + String(lc.billNo).trim().toUpperCase())) ||
                   (!lc.billNo && lc.name && cloudCustMap.get('p_' + String(lc.name).trim().toUpperCase()));
        if (!cc) return true;
        if (Number(lc.savedAt || lc.createdAt || 0) > Number(cc.savedAt || cc.createdAt || 0)) return true;
    }

    const listPairs = [
        { local: localState.purchases, cloud: cols.purchases },
        { local: localState.expenses, cloud: cols.expenses },
        { local: localState.cosPurchases, cloud: cols.cosPurchases },
        { local: localState.cosSales, cloud: cols.cosSales },
        { local: localState.demands, cloud: cols.demands },
        { local: localState.orders, cloud: cols.orders },
        { local: localState.orderNotes, cloud: cols.orderNotes },
        { local: localState.stockReturns, cloud: cols.stockReturns }
    ];
    for (const pair of listPairs) {
        const rawCloud = Array.isArray(pair.cloud) ? pair.cloud : Object.values(pair.cloud || {});
        const cMap = new Map();
        rawCloud.forEach(item => {
            if (!item) return;
            const k = String(item.id || item.billNo || '').trim();
            if (k) cMap.set(k, item);
        });
        for (const lItem of (pair.local || [])) {
            if (!lItem || isRecordDeleted(null, lItem)) continue;
            const k = String(lItem.id || lItem.billNo || '').trim();
            if (!k) continue;
            const cItem = cMap.get(k);
            if (!cItem) return true;
            if (Number(lItem.savedAt || lItem.createdAt || 0) > Number(cItem.savedAt || cItem.createdAt || 0)) return true;
        }
    }

    // Check if any local active record is not yet present in fia_data/ledger (migration needed)
    for (const col of LEDGER_COLLECTIONS) {
        const known = normalized.ledgerDigests[col] || {};
        for (const item of (localState[col] || [])) {
            if (!item) continue;
            const isDel = col === 'customers' ? isCustItemDeleted(item) : isItemDeleted(item, COLLECTION_TO_TYPE[col]);
            if (isDel) continue;
            const safeKey = getRecordCloudKey(col, item);
            if (safeKey && !known[safeKey]) return true;
        }
        const arch = (localState.archivedRecords && localState.archivedRecords[col]) || {};
        for (const k of Object.keys(arch)) {
            const safeKey = getRecordCloudKey(col, arch[k]) || toFirebaseSafeKey(k);
            if (safeKey && !known[safeKey]) return true;
        }
    }

    return false;
}

/**
 * Builds an atomic multi-path Firebase patch containing ONLY records that are new,
 * modified, or newly soft-archived compared to cloudDigests.
 * Never overwrites untouched records from other devices!
 */
export function buildPerRecordDeltaPatch(localState, cloudDigests = {}, lastScalars = null, options = {}) {
    const patch = {};
    const nextDigests = {};
    let changedCount = 0;

    LEDGER_COLLECTIONS.forEach(col => {
        const knownColDigests = (cloudDigests && cloudDigests[col]) ? cloudDigests[col] : {};
        nextDigests[col] = { ...knownColDigests };
        const type = COLLECTION_TO_TYPE[col];
        const emittedKeys = new Set();

        const activeList = Array.isArray(localState[col]) ? localState[col] : [];
        activeList.forEach(item => {
            if (!item || typeof item !== 'object') return;
            const deleted = col === 'customers' ? isCustItemDeleted(item) : isItemDeleted(item, type);
            if (deleted) return;
            const safeKey = getRecordCloudKey(col, item);
            if (!safeKey) return;
            emittedKeys.add(safeKey);

            const cleanItem = sanitizeForFirebase(item);
            if (cleanItem && cleanItem._deleted) delete cleanItem._deleted;
            const digest = computeRecordDigest(cleanItem);
            if (knownColDigests[safeKey] !== digest) {
                patch[`ledger/${col}/${safeKey}`] = cleanItem;
                nextDigests[col][safeKey] = digest;
                changedCount++;
            }
        });

        const archivedBucket = (localState.archivedRecords && localState.archivedRecords[col]) ? localState.archivedRecords[col] : {};
        Object.keys(archivedBucket).forEach(rawKey => {
            const archItem = archivedBucket[rawKey];
            if (!archItem || typeof archItem !== 'object') return;
            const safeKey = getRecordCloudKey(col, archItem) || toFirebaseSafeKey(rawKey);
            if (!safeKey || emittedKeys.has(safeKey)) return;

            const cleanArch = sanitizeForFirebase({
                ...archItem,
                _deleted: true,
                deletedAt: archItem.deletedAt || Date.now()
            });
            const digest = computeRecordDigest(cleanArch);
            if (knownColDigests[safeKey] !== digest) {
                patch[`ledger/${col}/${safeKey}`] = cleanArch;
                nextDigests[col][safeKey] = digest;
                changedCount++;
            }
        });
    });

    // Scalar settings
    const currentScalars = {
        clearedDayBookEntries: sanitizeForFirebase(localState.clearedDayBookEntries || []),
        dayBookOpeningBalance: Number(localState.dayBookOpeningBalance || 0),
        dayBookOpeningExpense: Number(localState.dayBookOpeningExpense || 0),
        appPin: String(localState.appPin || '1234')
    };

    const scalarChanged = !lastScalars ||
        JSON.stringify(currentScalars.clearedDayBookEntries) !== JSON.stringify(lastScalars.clearedDayBookEntries || []) ||
        currentScalars.dayBookOpeningBalance !== Number(lastScalars.dayBookOpeningBalance || 0) ||
        currentScalars.dayBookOpeningExpense !== Number(lastScalars.dayBookOpeningExpense || 0) ||
        currentScalars.appPin !== String(lastScalars.appPin || '1234');

    if (scalarChanged || options.forceMeta) {
        patch['clearedDayBookEntries'] = currentScalars.clearedDayBookEntries;
        patch['dayBookOpeningBalance'] = currentScalars.dayBookOpeningBalance;
        patch['dayBookOpeningExpense'] = currentScalars.dayBookOpeningExpense;
        patch['appPin'] = currentScalars.appPin;
    }

    // Tombstone IDs (strictly ID-only, for backward awareness)
    const cleanDeletedIds = Array.from(localState.deletedRecordIds || [])
        .map(sanitizeTombstoneKey)
        .filter(k =>
            k &&
            !k.startsWith('custname_') &&
            !k.startsWith('prodname_') &&
            !k.startsWith('pkgname_') &&
            !k.startsWith('exp_fp_') &&
            !k.startsWith('purch_fp_') &&
            !isBareBillNo(k)
        )
        .slice(-2000);

    if (changedCount > 0 || scalarChanged || options.forceMeta) {
        patch['_deletedIds'] = cleanDeletedIds;
        patch['_meta'] = {
            clientId: myFiaClientId,
            updatedAt: Date.now(),
            appVersion: APP_VERSION,
            minSupportedVersion: MIN_SUPPORTED_VERSION,
            schemaVersion: 2
        };
    }

    return {
        patch,
        changedCount,
        scalarChanged,
        nextDigests,
        nextScalars: currentScalars
    };
}

let autoPushTimer = null;
export function queueAutoPushToFirebase() {
    if (autoPushTimer) clearTimeout(autoPushTimer);
    autoPushTimer = setTimeout(() => {
        autoPushTimer = null;
        syncToFirebase();
    }, 400);
}

export function unmarkAllActiveLocalRecords() {
    const activeLocalKeys = new Set();
    const register = (list, keyFn) => {
        const arr = Array.isArray(list) ? list : Object.values(list || {});
        arr.forEach(item => {
            if (!item || item._deleted === true) return;
            const keys = keyFn(item);
            keys.forEach(k => {
                if (k) {
                    const sk = sanitizeTombstoneKey(k);
                    if (sk) activeLocalKeys.add(sk);
                    const raw = String(k).trim().toLowerCase();
                    if (raw) activeLocalKeys.add(raw);
                }
            });
        });
    };

    register(state.customers, c => [c.id]);
    register(state.cosSales, s => [s.id]);
    register(state.products, p => [p.id, p.barcode]);
    register(state.cosProducts, p => [p.id, p.barcode]);
    register(state.purchases, p => [p.id]);
    register(state.cosPurchases, p => [p.id]);
    register(state.expenses, e => [e.id]);
    register(state.stockReturns, r => [r.id]);
    register(state.packages, p => [p.id, p.name]);
    register(state.demands, d => [d.id]);
    register(state.orders, o => [o.id, o.orderNo]);
    register(state.orderNotes, n => [n.id]);

    activeLocalKeys.forEach(k => state.deletedRecordIds.delete(k));
    return activeLocalKeys;
}

export function buildSyncPayload() {
    const getSafeArray = (memArray, storageKey, filterFn) => {
        if (Array.isArray(memArray)) {
            return memArray.filter(filterFn);
        }
        try {
            if (typeof localStorage !== 'undefined') {
                const stored = JSON.parse(localStorage.getItem(storageKey) || '[]');
                if (Array.isArray(stored)) {
                    return stored.filter(filterFn);
                }
            }
        } catch(e) {}
        return [];
    };

    return {
        products: getSafeArray(state.products, 'fia_products', p => !isItemDeleted(p, 'product')),
        cosProducts: getSafeArray(state.cosProducts, 'fia_cosproducts', p => !isItemDeleted(p, 'cosProduct')),
        customers: getSafeArray(state.customers, 'fia_customers', c => !isCustItemDeleted(c)),
        purchases: getSafeArray(state.purchases, 'fia_purchases', p => !isItemDeleted(p, 'purchase')),
        expenses: getSafeArray(state.expenses, 'fia_expenses', e => !isItemDeleted(e, 'expense')),
        cosPurchases: getSafeArray(state.cosPurchases, 'fia_cospurchases', p => !isItemDeleted(p, 'cosPurchase')),
        cosSales: getSafeArray(state.cosSales, 'fia_cossales', s => !isItemDeleted(s, 'cosSale')),
        packages: getSafeArray(state.packages, 'fia_packages', p => !isItemDeleted(p, 'package')),
        demands: getSafeArray(state.demands, 'fia_demands', d => !isItemDeleted(d, 'demand')),
        orders: getSafeArray(state.orders, 'fia_orders', o => !isItemDeleted(o, 'order')),
        orderNotes: getSafeArray(state.orderNotes, 'fia_order_notes', n => !isItemDeleted(n, 'orderNote')),
        stockReturns: (state.stockReturns || []).filter(r => !isItemDeleted(r, 'stockReturn')),
        clearedDayBookEntries: state.clearedDayBookEntries || [],
        dayBookOpeningBalance: Number(state.dayBookOpeningBalance || 0),
        dayBookOpeningExpense: Number(state.dayBookOpeningExpense || 0),
        appPin: state.appPin || "1234",
        _deletedIds: (() => {
            unmarkAllActiveLocalRecords();
            return Array.from(state.deletedRecordIds)
                .map(sanitizeTombstoneKey)
                .filter(k =>
                    k &&
                    !k.startsWith('custname_') &&
                    !k.startsWith('prodname_') &&
                    !k.startsWith('pkgname_') &&
                    !k.startsWith('exp_fp_') &&
                    !k.startsWith('purch_fp_') &&
                    !isBareBillNo(k)
                )
                .slice(-2000);
        })(),
        _meta: {
            clientId: myFiaClientId,
            updatedAt: Date.now(),
            appVersion: APP_VERSION,
            minSupportedVersion: MIN_SUPPORTED_VERSION,
            schemaVersion: 2
        }
    };
}

let _renderAllThrottleTimer = null;

export function applyCloudData(data, isRealtimeEvent = false) {
    if (!data) return;

    // Version lock enforcement: block stale cached clients if cloud requires a newer version
    if (data._meta && isClientOutdatedAgainstMeta(data._meta, APP_VERSION)) {
        isCloudWriteBlockedByVersion = true;
        updateSyncStatus(false, `Update Required (v${data._meta.minSupportedVersion}) • Tap Version`);
        if (typeof window !== 'undefined' && !hasPromptedVersionUpgrade) {
            hasPromptedVersionUpgrade = true;
            console.warn(`[Version Lock] Client v${APP_VERSION} is older than required v${data._meta.minSupportedVersion}. Cloud writes paused.`);
            if (typeof window.forceAppUpdate === 'function') {
                setTimeout(() => {
                    try { window.forceAppUpdate(); } catch(e) {}
                }, 300);
            }
        }
    } else {
        isCloudWriteBlockedByVersion = false;
    }

    if (isRealtimeEvent && data._meta && data._meta.clientId === myFiaClientId) {
        return;
    }
    if (data._meta && data._meta.updatedAt) {
        lastLocalCloudUpdatedAt = Math.max(lastLocalCloudUpdatedAt, Number(data._meta.updatedAt || 0));
    }

    lastKnownCloudData = data;
    const normalizedCloud = normalizeCloudSnapshotToCollections(data);
    lastCloudLedgerDigests = normalizedCloud.ledgerDigests;
    lastCloudScalarSnapshot = {
        clearedDayBookEntries: sanitizeForFirebase(
            Array.isArray(data.clearedDayBookEntries) ? data.clearedDayBookEntries : Object.values(data.clearedDayBookEntries || {})
        ),
        dayBookOpeningBalance: Number(data.dayBookOpeningBalance || 0),
        dayBookOpeningExpense: Number(data.dayBookOpeningExpense || 0),
        appPin: String(data.appPin || '1234')
    };

    const hasLS = typeof localStorage !== 'undefined';
    const hadPendingFlag = hasLS && localStorage.getItem('fia_has_pending_sync') === 'true';
    const localHasAdditions = detectLocalUnsynced(state, data);

    hasCompletedInitialCloudSync = true;
    hasSettledInitialPull = true;
    if (typeof window !== 'undefined') {
        window._fiaInitialCloudSyncDone = true;
        window._fiaInitialCloudPullSettled = true;
    }

    // 1. Ingest remote tombstones (strictly ID-only) & soft-archived records from ledger
    const remoteDeleted = Array.isArray(data._deletedIds) ? data._deletedIds : (Array.isArray(data._deletedKeys) ? data._deletedKeys : []);
    remoteDeleted.forEach(k => {
        const cleanKey = sanitizeTombstoneKey(k);
        if (
            cleanKey &&
            !cleanKey.startsWith('custname_') &&
            !cleanKey.startsWith('prodname_') &&
            !cleanKey.startsWith('pkgname_') &&
            !cleanKey.startsWith('exp_fp_') &&
            !cleanKey.startsWith('purch_fp_') &&
            !isBareBillNo(cleanKey)
        ) {
            state.deletedRecordIds.add(cleanKey);
        }
    });

    LEDGER_COLLECTIONS.forEach(col => {
        const archMap = normalizedCloud.archivedByCollection[col] || {};
        Object.keys(archMap).forEach(safeKey => {
            const archRec = archMap[safeKey];
            if (!archRec) return;
            archiveSoftDeletedRecord(col, archRec);
            if (archRec.id) {
                const cleanId = sanitizeTombstoneKey(archRec.id);
                if (cleanId) state.deletedRecordIds.add(cleanId);
            }
        });
    });

    if (hasLS) {
        try {
            localStorage.setItem('fia_deleted_ids', JSON.stringify(Array.from(state.deletedRecordIds)));
        } catch(e) {}
    }

    const cloudCols = normalizedCloud.collections;

    // 1.5 Revive any non-cancelled Cocos Bakery records not yet v6-repaired if accidentally tombstoned
    const isCocosDbName = (n) => {
        const up = String(n || '').trim().toUpperCase();
        if (!up) return false;
        const stripped = up.replace(/[^A-Z0-9\u0D00-\u0D7F]/g, '');
        return up.includes('COCOS') || up.includes("COCO'S") || up.includes('COCO BAK') || up.includes('COCO BACK') ||
            up.includes('KOKOS') || up.includes('KOKKOS') || up.includes('KOCOS') ||
            up.includes('കോക്കോസ്') || up.includes('കോക്കോ') ||
            stripped.includes('COCOS') || stripped.includes('COCOBAK') || stripped.includes('COCOBACK') ||
            stripped.includes('KOKOS') || stripped.includes('KOCOS') ||
            stripped.includes('കോക്കോസ്') || stripped.includes('കോക്കോ') ||
            /\bCOCO\b/.test(up);
    };
    const reviveCocosFromList = (rawList, isCos) => {
        const arr = Array.isArray(rawList) ? rawList : Object.values(rawList || {});
        const hasV6 = arr.some(r => r && !r.isCancelled && r.status !== 'cancelled' && r._repairedBalance1035v6 === true && isCocosDbName(isCos ? (r.customer || r.name) : (r.name || r.customer)));
        if (hasV6) return;
        arr.forEach(r => {
            if (!r || r.isCancelled || r.status === 'cancelled' || r.id === 'cocos_due_recovery_1035') return;
            const nm = isCos ? (r.customer || r.name) : (r.name || r.customer);
            if (!isCocosDbName(nm)) return;
            if (r._deleted) delete r._deleted;
            if (r.id) state.deletedRecordIds.delete(String(r.id).trim().toLowerCase());
            const cleanN = String(nm || '').trim().toLowerCase();
            if (cleanN) {
                state.deletedRecordIds.delete('custname_' + cleanN);
                state.deletedRecordIds.delete('custname_' + cleanN.replace(/\s+/g, ''));
            }
        });
    };
    reviveCocosFromList(cloudCols.customers, false);
    reviveCocosFromList(cloudCols.cosSales, true);
    reviveCocosFromList(state.customers, false);
    reviveCocosFromList(state.cosSales, true);
    if (hasLS) {
        try {
            localStorage.setItem('fia_deleted_ids', JSON.stringify(Array.from(state.deletedRecordIds)));
        } catch(e) {}
    }

    // 2. Purge locally stored items that match explicit tombstones
    state.products = (state.products || []).filter(p => !isItemDeleted(p, 'product'));
    state.cosProducts = (state.cosProducts || []).filter(p => !isItemDeleted(p, 'cosProduct'));
    state.customers = (state.customers || []).filter(c => !isCustItemDeleted(c));
    state.purchases = (state.purchases || []).filter(p => !isItemDeleted(p, 'purchase'));
    state.expenses = (state.expenses || []).filter(e => !isItemDeleted(e, 'expense'));
    state.cosPurchases = (state.cosPurchases || []).filter(p => !isItemDeleted(p, 'cosPurchase'));
    state.cosSales = (state.cosSales || []).filter(s => !isItemDeleted(s, 'cosSale'));
    state.packages = (state.packages || []).filter(p => !isItemDeleted(p, 'package'));
    state.stockReturns = (state.stockReturns || []).filter(r => !isItemDeleted(r, 'stockReturn'));
    state.demands = (state.demands || []).filter(d => !isItemDeleted(d, 'demand'));
    state.orders = (state.orders || []).filter(o => !isItemDeleted(o, 'order'));
    state.orderNotes = (state.orderNotes || []).filter(n => !isItemDeleted(n, 'orderNote'));

    // 3. Safe bidirectional union across all collections
    state.products = mergeInventoryProducts(state.products, cloudCols.products);
    state.cosProducts = mergeInventoryProducts(state.cosProducts, cloudCols.cosProducts);
    state.customers = mergeCustomerBills(state.customers, cloudCols.customers);
    state.purchases = mergeCollection(state.purchases, cloudCols.purchases, 'id');
    state.expenses = mergeCollection(state.expenses, cloudCols.expenses, 'id');
    state.cosPurchases = mergeCollection(state.cosPurchases, cloudCols.cosPurchases, 'id');
    state.cosSales = mergeCosSales(state.cosSales, cloudCols.cosSales);
    state.packages = mergeInventoryProducts(state.packages, cloudCols.packages);
    state.stockReturns = mergeCollection(state.stockReturns, cloudCols.stockReturns, 'id');
    state.demands = mergeCollection(state.demands, cloudCols.demands, 'id');
    state.orders = mergeCollection(state.orders, cloudCols.orders, 'id');
    state.orderNotes = mergeCollection(state.orderNotes, cloudCols.orderNotes, 'id');
    ensureStableTransactionIds();
    normalizeLoadedProducts();
    normalizeCustomerRecords();
    normalizePurchases();

    if (data.clearedDayBookEntries) {
        const cloudCleared = Array.isArray(data.clearedDayBookEntries) ? data.clearedDayBookEntries : Object.values(data.clearedDayBookEntries);
        state.clearedDayBookEntries = Array.from(new Set([...(state.clearedDayBookEntries || []), ...cloudCleared]));
    }
    if (data.dayBookOpeningBalance !== undefined) state.dayBookOpeningBalance = Number(data.dayBookOpeningBalance || 0);
    if (data.dayBookOpeningExpense !== undefined) state.dayBookOpeningExpense = Number(data.dayBookOpeningExpense || 0);
    if (data.appPin) state.appPin = data.appPin;

    saveLocalStateSafely();
    state.isFirebaseConnected = true;
    if (!isCloudWriteBlockedByVersion) {
        updateSyncStatus(true, 'Cloud Data Synchronized');
    }

    updateBillingFormDisplays();

    // Auto-push local additions or promote legacy records into fia_data/ledger
    if (!isCloudWriteBlockedByVersion && (hadPendingFlag || localHasAdditions || !normalizedCloud.hasLedgerNode)) {
        console.log('[Sync Engine] Local additions or ledger migration pending. Scheduling atomic delta sync...');
        if (hasLS) {
            localStorage.setItem('fia_has_pending_sync', 'true');
        }
        queueAutoPushToFirebase();
    }

    // Trigger automatic daily cloud backup check once per day
    if (!isCloudWriteBlockedByVersion && typeof navigator !== 'undefined' && navigator.onLine) {
        ensureDailyCloudBackup(data).catch(() => {});
    }

    if (typeof window !== 'undefined') {
        if (_renderAllThrottleTimer) clearTimeout(_renderAllThrottleTimer);
        _renderAllThrottleTimer = setTimeout(() => {
            _renderAllThrottleTimer = null;
            if (window.renderAll) window.renderAll();
            if (typeof window.renderAccounts === 'function') window.renderAccounts();
            if (window.__fiaSalesHistoryFilter === 'customer') {
                if (typeof window.renderCustomerSalesHistory === 'function') window.renderCustomerSalesHistory();
            } else {
                if (window.renderSalesHistory) window.renderSalesHistory();
            }
            if (window.updateStockReturnDropdowns) window.updateStockReturnDropdowns();
            if (window.renderStockReturnHistory) window.renderStockReturnHistory();
            if (typeof window.renderConsolidatedStockReport === 'function') window.renderConsolidatedStockReport();
            if (typeof window.renderPackageConsolidationReport === 'function') window.renderPackageConsolidationReport();
            if (typeof window.renderDno === 'function') window.renderDno();
        }, 120);
    }
}

export function updateBillingFormDisplays() {
    if (typeof document === 'undefined') return;
    try {
        const billNoEl = document.getElementById('billNumberDisplay');
        const idxEl = document.getElementById('custIndex');
        if (billNoEl && (!idxEl || String(idxEl.value) === '-1')) {
            if (typeof window.getNextBillNumber === 'function') {
                billNoEl.textContent = window.getNextBillNumber();
            }
        }
        const cosBillNoEl = document.getElementById('cosBillNumberDisplay');
        const cosIdxEl = document.getElementById('cosSIndex');
        if (cosBillNoEl && (!cosIdxEl || String(cosIdxEl.value) === '-1')) {
            if (typeof window.getNextCosBillNumber === 'function') {
                cosBillNoEl.textContent = window.getNextCosBillNumber();
            }
        }
    } catch (e) {
        console.warn('updateBillingFormDisplays error:', e);
    }
}

let isSyncing = false;
let queuedSync = false;

export async function fetchDirectCloudData() {
    if (typeof navigator === 'undefined' || !navigator.onLine) return null;
    try {
        const token = await getFirebaseAuthToken();
        const authQuery = token ? `?auth=${encodeURIComponent(token)}` : '';

        // Check _meta first: if schemaVersion >= 2, fetch only active nodes (skips _backups!)
        const metaRes = await fetch(`https://fia-clean-and-care-default-rtdb.firebaseio.com/fia_data/_meta.json${authQuery}`, { cache: 'no-store' });
        let meta = null;
        if (metaRes.ok) {
            meta = await metaRes.json();
        } else if (metaRes.status === 401 || metaRes.status === 403) {
            throw new Error('PERMISSION_DENIED');
        }

        if (meta && Number(meta.schemaVersion || 0) >= 2) {
            const paths = ['ledger', 'clearedDayBookEntries', 'dayBookOpeningBalance', 'dayBookOpeningExpense', 'appPin', '_deletedIds'];
            const responses = await Promise.all(paths.map(p =>
                fetch(`https://fia-clean-and-care-default-rtdb.firebaseio.com/fia_data/${p}.json${authQuery}`, { cache: 'no-store' })
                    .then(r => {
                        if (r.status === 401 || r.status === 403) throw new Error('PERMISSION_DENIED');
                        return r.ok ? r.json() : null;
                    })
            ));
            return {
                _meta: meta,
                ledger: responses[0] || {},
                clearedDayBookEntries: responses[1] || [],
                dayBookOpeningBalance: responses[2] ?? 0,
                dayBookOpeningExpense: responses[3] ?? 0,
                appPin: responses[4] || '1234',
                _deletedIds: responses[5] || []
            };
        }

        const baseUrl = `https://fia-clean-and-care-default-rtdb.firebaseio.com/fia_data.json${authQuery}`;
        const res = await fetch(baseUrl, { cache: 'no-store' });
        if (!res.ok) {
            console.warn('[Sync Engine] Direct REST fetch status:', res.status);
            if (res.status === 401 || res.status === 403) {
                throw new Error('PERMISSION_DENIED');
            }
            return null;
        }
        return await res.json();
    } catch (e) {
        if (String(e?.message).includes('PERMISSION')) throw e;
        console.warn('[Sync Engine] Direct REST pull notice:', e);
        return null;
    }
}

export async function fetchDirectCloudMeta() {
    if (typeof navigator === 'undefined' || !navigator.onLine) return null;
    try {
        const token = await getFirebaseAuthToken();
        const baseUrl = 'https://fia-clean-and-care-default-rtdb.firebaseio.com/fia_data/_meta.json';
        const url = token ? `${baseUrl}?auth=${encodeURIComponent(token)}` : baseUrl;
        const res = await fetch(url, { cache: 'no-store' });
        if (!res.ok) {
            if (res.status === 401 || res.status === 403) throw new Error('PERMISSION_DENIED');
            return null;
        }
        return await res.json();
    } catch (e) {
        if (String(e?.message).includes('PERMISSION')) throw e;
        return null;
    }
}

export async function patchDirectCloudData(patchObj) {
    if (typeof navigator === 'undefined' || !navigator.onLine) return false;
    try {
        const token = await getFirebaseAuthToken();
        const baseUrl = 'https://fia-clean-and-care-default-rtdb.firebaseio.com/fia_data.json';
        const url = token ? `${baseUrl}?auth=${encodeURIComponent(token)}` : baseUrl;
        const res = await fetch(url, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(patchObj)
        });
        if (!res.ok) {
            console.warn('[Sync Engine] Direct REST PATCH status:', res.status);
            if (res.status === 401 || res.status === 403) {
                throw new Error('PERMISSION_DENIED');
            }
            return false;
        }
        return true;
    } catch (e) {
        if (String(e?.message).includes('PERMISSION')) throw e;
        console.warn('[Sync Engine] Direct REST PATCH notice:', e);
        return false;
    }
}

// Retained export name for compatibility, now uses atomic PATCH instead of destructive PUT
export async function pushDirectCloudData(patchOrPayload) {
    return patchDirectCloudData(patchOrPayload);
}

async function writeCloudPathWithFallback(subPath, value, useSiblingRoot = false) {
    const cleanSub = String(subPath || '').replace(/^\/+/, '');
    const fullRefPath = useSiblingRoot ? cleanSub : `fia_data/${cleanSub}`;
    const cleanVal = sanitizeForFirebase(value);

    if (typeof window !== 'undefined' && window.FB_DB) {
        try {
            const p = window.FB_DB.ref(fullRefPath).set(cleanVal);
            const t = new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 8000));
            await Promise.race([p, t]);
            return true;
        } catch (err) {
            if (String(err?.message || err?.code || '').toUpperCase().includes('PERMISSION')) {
                return false;
            }
        }
    }

    try {
        const token = await getFirebaseAuthToken();
        const baseUrl = `https://fia-clean-and-care-default-rtdb.firebaseio.com/${fullRefPath}.json`;
        const url = token ? `${baseUrl}?auth=${encodeURIComponent(token)}` : baseUrl;
        const res = await fetch(url, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(cleanVal)
        });
        return res.ok;
    } catch (e) {
        return false;
    }
}

async function readCloudPathWithFallback(subPath, useSiblingRoot = false) {
    const cleanSub = String(subPath || '').replace(/^\/+/, '');
    const fullRefPath = useSiblingRoot ? cleanSub : `fia_data/${cleanSub}`;
    try {
        const token = await getFirebaseAuthToken();
        const baseUrl = `https://fia-clean-and-care-default-rtdb.firebaseio.com/${fullRefPath}.json`;
        const url = token ? `${baseUrl}?auth=${encodeURIComponent(token)}` : baseUrl;
        const res = await fetch(url, { cache: 'no-store' });
        if (!res.ok) return null;
        return await res.json();
    } catch (e) {
        return null;
    }
}

async function ensurePreMigrationBackupIfNeeded(rawCloudData) {
    if (hasEnsuredPreMigrationBackup) return;
    if (!rawCloudData || typeof rawCloudData !== 'object') return;
    if (rawCloudData.ledger && rawCloudData._meta && Number(rawCloudData._meta.schemaVersion || 0) >= 2) {
        hasEnsuredPreMigrationBackup = true;
        return;
    }

    const existingBackup = await readCloudPathWithFallback('_backups/pre_v53_migration');
    if (existingBackup) {
        hasEnsuredPreMigrationBackup = true;
        return;
    }

    const cleanSnapshot = sanitizeForFirebase({ ...rawCloudData });
    if (cleanSnapshot && typeof cleanSnapshot === 'object') {
        delete cleanSnapshot._backups;
    }
    const backupEnvelope = {
        backupVersion: 2,
        reason: 'pre_v53_migration_safety_snapshot',
        createdAt: new Date().toISOString(),
        data: cleanSnapshot
    };

    await writeCloudPathWithFallback('_backups/pre_v53_migration', backupEnvelope, false);
    // Best-effort sibling backup (isolated from fia_data)
    await writeCloudPathWithFallback('fia_backups/pre_v53_migration', backupEnvelope, true);
    hasEnsuredPreMigrationBackup = true;
}

/**
 * Automatic Daily Cloud Backup (runs at most once per local calendar day).
 * Never overwrites an existing backup for today, and retains up to 30 days.
 */
export async function ensureDailyCloudBackup(cloudDataRef = null, options = {}) {
    if (isCreatingDailyBackup) return false;
    if (typeof navigator === 'undefined' || !navigator.onLine) return false;
    if (isCloudWriteBlockedByVersion) return false;

    const todayKey = options.dateKey || getLocalDateKey();
    const hasLS = typeof localStorage !== 'undefined';
    if (!options.force && hasLS && localStorage.getItem('fia_last_cloud_backup_date') === todayKey) {
        return true;
    }

    isCreatingDailyBackup = true;
    try {
        const backupId = `daily_${todayKey}`;
        const existingToday = options.checkExistingFn
            ? await options.checkExistingFn(backupId)
            : await readCloudPathWithFallback(`_backups/${backupId}`);

        if (existingToday) {
            if (hasLS) localStorage.setItem('fia_last_cloud_backup_date', todayKey);
            return true;
        }

        const snapshotPayload = buildSyncPayload();
        const backupRecord = {
            backupVersion: 2,
            app: 'FIA CLEAN & CARE',
            appVersion: APP_VERSION,
            snapshotDate: todayKey,
            createdAt: new Date().toISOString(),
            clientId: myFiaClientId,
            data: sanitizeForFirebase(snapshotPayload)
        };

        let wrote = false;
        if (options.writeFn) {
            wrote = await options.writeFn(backupId, backupRecord);
        } else {
            wrote = await writeCloudPathWithFallback(`_backups/${backupId}`, backupRecord, false);
            // Best-effort isolated sibling copy
            writeCloudPathWithFallback(`fia_backups/${backupId}`, backupRecord, true).catch(() => {});
        }

        if (wrote) {
            if (hasLS) localStorage.setItem('fia_last_cloud_backup_date', todayKey);
            // Prune daily backups older than 30 days (shallow key check only)
            if (!options.skipPrune) {
                try {
                    const token = await getFirebaseAuthToken();
                    const baseUrl = 'https://fia-clean-and-care-default-rtdb.firebaseio.com/fia_data/_backups.json';
                    const url = token ? `${baseUrl}?shallow=true&auth=${encodeURIComponent(token)}` : `${baseUrl}?shallow=true`;
                    const res = await fetch(url, { cache: 'no-store' });
                    if (res.ok) {
                        const keysObj = await res.json();
                        if (keysObj && typeof keysObj === 'object') {
                            const dailyKeys = Object.keys(keysObj).filter(k => /^daily_\d{4}-\d{2}-\d{2}$/.test(k)).sort();
                            while (dailyKeys.length > 30) {
                                const oldest = dailyKeys.shift();
                                const delUrl = token
                                    ? `https://fia-clean-and-care-default-rtdb.firebaseio.com/fia_data/_backups/${oldest}.json?auth=${encodeURIComponent(token)}`
                                    : `https://fia-clean-and-care-default-rtdb.firebaseio.com/fia_data/_backups/${oldest}.json`;
                                fetch(delUrl, { method: 'DELETE' }).catch(() => {});
                            }
                        }
                    }
                } catch (pruneErr) {}
            }
        }
        return wrote;
    } catch (e) {
        console.warn('[Backup Engine] Daily cloud backup notice:', e);
        return false;
    } finally {
        isCreatingDailyBackup = false;
    }
}

async function applyMultiPathUpdate(patchObj) {
    if (!patchObj || Object.keys(patchObj).length === 0) return true;
    const cleanPatch = sanitizeForFirebase(patchObj);

    if (typeof window === 'undefined' || !window.FB_DB) {
        const ok = await patchDirectCloudData(cleanPatch);
        if (!ok) throw new Error('Direct REST PATCH failed');
        return true;
    }

    const writePromise = window.FB_DB.ref('fia_data').update(cleanPatch);
    const writeTimeout = new Promise((_, reject) => setTimeout(() => reject(new Error('Firebase update timeout (network slow)')), 8000));
    return Promise.race([writePromise, writeTimeout]).catch(sdkErr => {
        if (String(sdkErr?.message || sdkErr?.code || '').toUpperCase().includes('PERMISSION')) {
            throw sdkErr;
        }
        console.warn('[Sync Engine] SDK update stalled or timed out. Falling back to direct HTTPS REST PATCH...', sdkErr);
        return patchDirectCloudData(cleanPatch).then(ok => {
            if (ok) return true;
            throw sdkErr;
        });
    });
}

export async function syncToFirebase(options = {}) {
    ensureStableTransactionIds();
    saveLocalStateSafely();
    createAutomaticLocalBackup();
    const hasLS = typeof localStorage !== 'undefined';
    if (hasLS) {
        localStorage.setItem('fia_has_pending_sync', 'true');
    }

    if (isCloudWriteBlockedByVersion) {
        updateSyncStatus(false, 'Update Required • Tap Version');
        isSyncing = false;
        return false;
    }

    if (typeof navigator === 'undefined' || !navigator.onLine) {
        state.isFirebaseConnected = false;
        updateSyncStatus(false, 'Working under offline mode');
        isSyncing = false;
        return true;
    }

    if (isSyncing) {
        queuedSync = true;
        return true;
    }

    isSyncing = true;

    try {
        // Pre-Push Pull Guard: never push from a cold device before merging cloud state
        if (!hasSettledInitialPull && !options.skipInitialPullGuard) {
            await pullFromFirebase();
            if (isCloudWriteBlockedByVersion) {
                isSyncing = false;
                return false;
            }
        }

        if (lastKnownCloudData && !hasEnsuredPreMigrationBackup) {
            await ensurePreMigrationBackupIfNeeded(lastKnownCloudData);
        }

        const authReady = ensureFirebaseAuth ? ensureFirebaseAuth().catch(() => null) : Promise.resolve(null);
        await authReady;

        if (options.replaceAllLedger === true) {
            // Explicit user-confirmed restore: archive current cloud state first, then replace ledger cleanly
            const preRestoreSnap = await fetchDirectCloudData().catch(() => null);
            if (preRestoreSnap) {
                await writeCloudPathWithFallback(`_backups/pre_restore_${Date.now()}`, {
                    backupVersion: 2,
                    reason: 'pre_manual_restore',
                    createdAt: new Date().toISOString(),
                    data: sanitizeForFirebase(preRestoreSnap)
                }, false);
            }
            const nextLedger = {};
            const nextDigests = {};
            LEDGER_COLLECTIONS.forEach(col => {
                nextLedger[col] = {};
                nextDigests[col] = {};
                const type = COLLECTION_TO_TYPE[col];
                (state[col] || []).forEach(item => {
                    if (!item) return;
                    const deleted = col === 'customers' ? isCustItemDeleted(item) : isItemDeleted(item, type);
                    if (deleted) return;
                    const safeKey = getRecordCloudKey(col, item);
                    if (!safeKey) return;
                    const cleanItem = sanitizeForFirebase(item);
                    nextLedger[col][safeKey] = cleanItem;
                    nextDigests[col][safeKey] = computeRecordDigest(cleanItem);
                });
            });
            const replacePatch = {
                ledger: nextLedger,
                clearedDayBookEntries: sanitizeForFirebase(state.clearedDayBookEntries || []),
                dayBookOpeningBalance: Number(state.dayBookOpeningBalance || 0),
                dayBookOpeningExpense: Number(state.dayBookOpeningExpense || 0),
                appPin: String(state.appPin || '1234'),
                _deletedIds: [],
                _meta: {
                    clientId: myFiaClientId,
                    updatedAt: Date.now(),
                    appVersion: APP_VERSION,
                    minSupportedVersion: MIN_SUPPORTED_VERSION,
                    schemaVersion: 2
                }
            };
            await applyMultiPathUpdate(replacePatch);
            lastCloudLedgerDigests = nextDigests;
            lastCloudScalarSnapshot = {
                clearedDayBookEntries: replacePatch.clearedDayBookEntries,
                dayBookOpeningBalance: replacePatch.dayBookOpeningBalance,
                dayBookOpeningExpense: replacePatch.dayBookOpeningExpense,
                appPin: replacePatch.appPin
            };
        } else {
            const forceMeta = !lastKnownCloudData || !lastKnownCloudData._meta || Number(lastKnownCloudData._meta.schemaVersion || 0) < 2;
            const delta = buildPerRecordDeltaPatch(state, lastCloudLedgerDigests, lastCloudScalarSnapshot, { forceMeta });
            if (Object.keys(delta.patch).length > 0) {
                await applyMultiPathUpdate(delta.patch);
                lastCloudLedgerDigests = delta.nextDigests;
                lastCloudScalarSnapshot = delta.nextScalars;
            }
        }

        lastLocalCloudUpdatedAt = Date.now();
        if (hasLS) {
            localStorage.removeItem('fia_has_pending_sync');
        }
        state.isFirebaseConnected = true;
        updateSyncStatus(true, 'Cloud Data Synchronized');
        updateBillingFormDisplays();
        ensureDailyCloudBackup(lastKnownCloudData).catch(() => {});
        return true;
    } catch (err) {
        console.warn("Firebase write error or timeout notice:", err);
        const errStr = String(err?.message || err?.code || err || '').toUpperCase();
        if (errStr.includes('PERMISSION') || errStr.includes('AUTH')) {
            console.warn('Firebase Write PERMISSION_DENIED. Attempting auto-auth...');
            state.isFirebaseConnected = false;
            updateSyncStatus(null, 'Connecting to Cloud Security...');
            if (ensureFirebaseAuth) {
                ensureFirebaseAuth().then(u => {
                    if (u) {
                        syncToFirebase(options);
                    } else {
                        updateSyncStatus(false, 'Cloud Auth Required • Tap Settings');
                    }
                }).catch(() => {
                    updateSyncStatus(false, 'Cloud Auth Required • Tap Settings');
                });
            } else {
                updateSyncStatus(false, 'Cloud Auth Required • Tap Settings');
            }
        } else if (typeof navigator === 'undefined' || !navigator.onLine) {
            state.isFirebaseConnected = false;
            updateSyncStatus(false, 'Working under offline mode');
        } else {
            updateSyncStatus(null, 'Syncing to Cloud (Retrying)...');
            setTimeout(() => {
                if (hasLS && localStorage.getItem('fia_has_pending_sync') === 'true' && navigator.onLine) {
                    syncToFirebase();
                }
            }, 3000);
        }
        return false;
    } finally {
        isSyncing = false;
        if (queuedSync) {
            queuedSync = false;
            syncToFirebase();
        }
    }
}

export function pullFromFirebase() {
    const markPullSettled = () => {
        hasSettledInitialPull = true;
        if (typeof window !== 'undefined') {
            window._fiaInitialCloudPullSettled = true;
            if (typeof window.auditAndRepairCustomerBalances === 'function') {
                try { window.auditAndRepairCustomerBalances(); } catch (e) {}
            }
            if (typeof window.renderAll === 'function') {
                try { window.renderAll(); } catch (e) {}
            }
        }
    };

    if (typeof navigator === 'undefined' || !navigator.onLine) {
        state.isFirebaseConnected = false;
        updateSyncStatus(false, 'Working under offline mode');
        markPullSettled();
        return Promise.resolve(false);
    }

    return fetchDirectCloudData().then(restData => {
        if (restData) {
            applyCloudData(restData, false);
            return true;
        }
        throw new Error('REST pull returned empty, fallback to SDK');
    }).catch(err => {
        const errStr = String(err?.message || err?.code || err || '').toUpperCase();
        if (errStr.includes('PERMISSION') || errStr.includes('AUTH')) {
            throw err;
        }
        if (typeof window === 'undefined' || !window.FB_DB) {
            markPullSettled();
            return false;
        }
        const authReady = ensureFirebaseAuth ? ensureFirebaseAuth().catch(() => null) : Promise.resolve(null);
        return authReady.then(() => {
            const pullPromise = window.FB_DB.ref('fia_data').once('value');
            const pullTimeout = new Promise((_, reject) => setTimeout(() => reject(new Error('Firebase pull timeout (network slow)')), 20000));
            return Promise.race([pullPromise, pullTimeout]);
        }).then(function(snapshot) {
            const data = snapshot ? snapshot.val() : null;
            if (data) {
                applyCloudData(data, false);
                return true;
            } else {
                hasCompletedInitialCloudSync = true;
                hasSettledInitialPull = true;
                if (typeof window !== 'undefined') {
                    window._fiaInitialCloudSyncDone = true;
                    window._fiaInitialCloudPullSettled = true;
                    if (typeof window.auditAndRepairCustomerBalances === 'function') {
                        try { window.auditAndRepairCustomerBalances(); } catch (e) {}
                    }
                }
                if (state.products.length || state.customers.length || state.cosProducts.length || state.purchases.length) {
                    syncToFirebase({ skipInitialPullGuard: true });
                }
                return false;
            }
        });
    }).catch(function(error) {
        console.warn("Firebase pull notice:", error);
        const errStr = String(error?.message || error?.code || error || '').toUpperCase();
        if (errStr.includes('PERMISSION') || errStr.includes('AUTH')) {
            console.warn('Firebase Pull Auth notice. Attempting auto-auth...');
            state.isFirebaseConnected = false;
            updateSyncStatus(null, 'Connecting to Cloud Security...');
            if (ensureFirebaseAuth) {
                return ensureFirebaseAuth().then(u => {
                    if (u) {
                        return pullFromFirebase();
                    } else {
                        updateSyncStatus(false, 'Cloud Auth Required • Tap Settings');
                        markPullSettled();
                        return false;
                    }
                }).catch(() => {
                    updateSyncStatus(false, 'Cloud Auth Required • Tap Settings');
                    markPullSettled();
                    return false;
                });
            } else {
                updateSyncStatus(false, 'Cloud Auth Required • Tap Settings');
                markPullSettled();
                return false;
            }
        } else if (typeof navigator === 'undefined' || !navigator.onLine) {
            state.isFirebaseConnected = false;
            updateSyncStatus(false, 'Working under offline mode');
            markPullSettled();
            return false;
        } else {
            console.log('[Sync Engine] Pull latency or network notice:', error);
            updateSyncStatus(null, 'Connecting to Cloud Database...');
            markPullSettled();
            return false;
        }
    });
}

let realtimeListenerRef = null;
let realtimeListenerCallback = null;
let realtimeMetaListenerRef = null;
let realtimeMetaListenerCallback = null;
let realtimeRetryTimeout = null;

let isCheckingRemoteMeta = false;
export async function checkRemoteTimestampFast() {
    if (typeof navigator === 'undefined' || !navigator.onLine || typeof window === 'undefined' || !window.FB_DB || isCheckingRemoteMeta) return;
    isCheckingRemoteMeta = true;
    try {
        const snap = await window.FB_DB.ref('fia_data/_meta').once('value');
        const meta = snap ? snap.val() : null;
        if (meta && isClientOutdatedAgainstMeta(meta, APP_VERSION)) {
            isCloudWriteBlockedByVersion = true;
            updateSyncStatus(false, `Update Required (v${meta.minSupportedVersion}) • Tap Version`);
            return;
        }
        if (meta && meta.clientId !== myFiaClientId) {
            const remoteTime = Number(meta.updatedAt || 0);
            if (remoteTime > lastLocalCloudUpdatedAt) {
                console.log('[FastSync Heartbeat] Remote change detected via meta (' + remoteTime + ' > ' + lastLocalCloudUpdatedAt + '). Pulling...');
                lastLocalCloudUpdatedAt = remoteTime;
                await pullFromFirebase();
            }
        }
    } catch (e) {
        try {
            const restMeta = await fetchDirectCloudMeta();
            if (restMeta && isClientOutdatedAgainstMeta(restMeta, APP_VERSION)) {
                isCloudWriteBlockedByVersion = true;
                updateSyncStatus(false, `Update Required (v${restMeta.minSupportedVersion}) • Tap Version`);
                return;
            }
            if (restMeta && restMeta.clientId !== myFiaClientId) {
                const remoteTime = Number(restMeta.updatedAt || 0);
                if (remoteTime > lastLocalCloudUpdatedAt) {
                    console.log('[FastSync REST Heartbeat] Remote change detected (' + remoteTime + ' > ' + lastLocalCloudUpdatedAt + '). Pulling...');
                    lastLocalCloudUpdatedAt = remoteTime;
                    await pullFromFirebase();
                }
            }
        } catch (restErr) {}
    } finally {
        isCheckingRemoteMeta = false;
    }
}

export function attachRealtimeListener() {
    if (typeof window === 'undefined' || !window.FB_DB) return;
    if (realtimeRetryTimeout) {
        clearTimeout(realtimeRetryTimeout);
        realtimeRetryTimeout = null;
    }
    if (realtimeListenerRef && realtimeListenerCallback) {
        try {
            realtimeListenerRef.off('value', realtimeListenerCallback);
        } catch(e) {}
        realtimeListenerRef = null;
        realtimeListenerCallback = null;
    }
    if (realtimeMetaListenerRef && realtimeMetaListenerCallback) {
        try {
            realtimeMetaListenerRef.off('value', realtimeMetaListenerCallback);
        } catch(e) {}
        realtimeMetaListenerRef = null;
        realtimeMetaListenerCallback = null;
    }

    // 1. Lightweight _meta listener (sub-100ms response + version lock enforcement)
    realtimeMetaListenerRef = window.FB_DB.ref('fia_data/_meta');
    realtimeMetaListenerCallback = function(snapshot) {
        const meta = snapshot ? snapshot.val() : null;
        if (!meta) return;
        if (isClientOutdatedAgainstMeta(meta, APP_VERSION)) {
            isCloudWriteBlockedByVersion = true;
            updateSyncStatus(false, `Update Required (v${meta.minSupportedVersion}) • Tap Version`);
            return;
        }
        if (meta.clientId === myFiaClientId) return;
        const remoteTime = Number(meta.updatedAt || 0);
        if (remoteTime > lastLocalCloudUpdatedAt) {
            console.log('[FastSync Realtime] _meta changed remotely (' + remoteTime + ' > ' + lastLocalCloudUpdatedAt + '). Instant pull...');
            lastLocalCloudUpdatedAt = remoteTime;
            pullFromFirebase();
        }
    };
    realtimeMetaListenerRef.on('value', realtimeMetaListenerCallback, function(err) {
        console.warn('Realtime _meta listener notice:', err);
    });

    // 2. Per-record ledger listener (never downloads _backups!)
    realtimeListenerRef = window.FB_DB.ref('fia_data/ledger');
    realtimeListenerCallback = function(snapshot) {
        const ledgerData = snapshot ? snapshot.val() : null;
        if (ledgerData) {
            applyCloudData({
                ...(lastKnownCloudData || {}),
                ledger: ledgerData
            }, true);
        }
    };

    realtimeListenerRef.on('value', realtimeListenerCallback, function(error) {
        console.warn("Firebase Realtime Read Notice:", error);
        const errStr = String(error?.message || error?.code || error || '').toUpperCase();

        if (errStr.includes('PERMISSION') || errStr.includes('AUTH')) {
            console.warn("Firebase PERMISSION_DENIED on realtime listener - re-authenticating...");
            state.isFirebaseConnected = false;
            updateSyncStatus(null, 'Connecting to Cloud Security...');
            if (ensureFirebaseAuth) {
                ensureFirebaseAuth().then(user => {
                    if (user) {
                        setTimeout(attachRealtimeListener, 1500);
                    } else {
                        updateSyncStatus(false, 'Cloud Auth Required • Tap Settings');
                    }
                }).catch(() => {
                    updateSyncStatus(false, 'Cloud Auth Required • Tap Settings');
                });
            } else {
                updateSyncStatus(false, 'Cloud Auth Required • Tap Settings');
            }
        } else if (typeof navigator === 'undefined' || !navigator.onLine) {
            state.isFirebaseConnected = false;
            updateSyncStatus(false, 'Working under offline mode');
        } else {
            console.log('[Sync Engine] Transient realtime listener error. Scheduling auto-reconnect...');
            updateSyncStatus(null, 'Reconnecting to Cloud...');
            realtimeRetryTimeout = setTimeout(() => {
                attachRealtimeListener();
            }, 3000);
        }
        if (window.renderAll) window.renderAll();
    });
}

let offlineDebounceTimer = null;

export function startRealtimeSync() {
    if (typeof window === 'undefined' || !window.FB_DB) {
        updateSyncStatus(false, 'Working under offline mode');
        return;
    }
    updateSyncStatus(null, 'Connecting to Cloud Database...');

    const checkAndSync = () => {
        if (ensureFirebaseAuth) {
            ensureFirebaseAuth().then(() => {
                attachRealtimeListener();
                pullFromFirebase().then(() => {
                    if (typeof localStorage !== 'undefined' && localStorage.getItem('fia_has_pending_sync') === 'true') {
                        syncToFirebase();
                    }
                });
            }).catch(() => {
                attachRealtimeListener();
                pullFromFirebase();
            });
        } else {
            attachRealtimeListener();
            pullFromFirebase().then(() => {
                if (typeof localStorage !== 'undefined' && localStorage.getItem('fia_has_pending_sync') === 'true') {
                    syncToFirebase();
                }
            });
        }
    };

    if (navigator.onLine) {
        checkAndSync();
    }

    window.FB_DB.ref('.info/connected').on('value', function(snap) {
        const isOnline = snap.val() === true;
        if (isOnline) {
            if (offlineDebounceTimer) {
                clearTimeout(offlineDebounceTimer);
                offlineDebounceTimer = null;
            }
            state.isFirebaseConnected = true;
            if (!isCloudWriteBlockedByVersion) {
                updateSyncStatus(true, 'Cloud Data Synchronized');
            }
            checkAndSync();
        } else {
            if (navigator.onLine) {
                updateSyncStatus(null, 'Connecting to Cloud Database...');
                if (!offlineDebounceTimer) {
                    offlineDebounceTimer = setTimeout(() => {
                        if (!state.isFirebaseConnected) {
                            updateSyncStatus(false, 'Working under offline mode');
                        }
                    }, 15000);
                }
            } else {
                state.isFirebaseConnected = false;
                updateSyncStatus(false, 'Working under offline mode');
            }
        }
    });

    window.addEventListener('online', function() {
        if (offlineDebounceTimer) {
            clearTimeout(offlineDebounceTimer);
            offlineDebounceTimer = null;
        }
        updateSyncStatus(null, 'Connecting to Cloud Database...');
        if (window.FB_DB) {
            try { window.FB_DB.goOnline(); } catch(e) {}
        }
        checkAndSync();
    });

    window.addEventListener('offline', function() {
        if (offlineDebounceTimer) {
            clearTimeout(offlineDebounceTimer);
            offlineDebounceTimer = null;
        }
        state.isFirebaseConnected = false;
        updateSyncStatus(false, 'Working under offline mode');
    });

    document.addEventListener('visibilitychange', function() {
        if (document.visibilityState === 'visible') {
            console.log('[Sync Engine] App visible/resumed. Refreshing cloud sync...');
            if (window.FB_DB) {
                try { window.FB_DB.goOnline(); } catch(e) {}
            }
            if (navigator.onLine) {
                checkRemoteTimestampFast();
            }
        }
    });

    window.addEventListener('focus', function() {
        if (window.FB_DB) {
            try { window.FB_DB.goOnline(); } catch(e) {}
        }
        if (navigator.onLine) {
            checkRemoteTimestampFast();
        }
    });

    setInterval(() => {
        if (navigator.onLine && window.FB_DB) {
            if (!realtimeListenerRef || !realtimeMetaListenerRef) {
                console.log('[Sync Engine Watchdog] Re-attaching dormant realtime listener...');
                attachRealtimeListener();
            }
            if (!state.isFirebaseConnected) {
                try { window.FB_DB.goOnline(); } catch(e) {}
            }
            checkRemoteTimestampFast();
        }
    }, 5000);

    checkAndSync();
}

export async function manualCloudSync() {
    updateSyncStatus(null, 'Syncing with Cloud...');

    if (typeof navigator === 'undefined' || !navigator.onLine) {
        updateSyncStatus(false, 'Working under offline mode');
        alert('⚠️ Device is offline. Offline records are safely stored locally and will sync once connected.');
        return false;
    }

    let user = null;
    if (ensureFirebaseAuth) {
        try {
            user = await ensureFirebaseAuth();
        } catch (e) {
            console.warn('Manual sync auth notice:', e);
        }
    }

    try {
        const pullOk = await pullFromFirebase();
        if (isCloudWriteBlockedByVersion) {
            if (typeof window !== 'undefined' && typeof window.forceAppUpdate === 'function') {
                window.forceAppUpdate();
            }
            return false;
        }
        const syncOk = await syncToFirebase();

        if (pullOk || syncOk) {
            if (window.renderAll) window.renderAll();
            if (window.__fiaSalesHistoryFilter === 'customer') {
                if (typeof window.renderCustomerSalesHistory === 'function') window.renderCustomerSalesHistory();
            } else {
                if (typeof window.renderSalesHistory === 'function') window.renderSalesHistory();
            }
            updateBillingFormDisplays();
            alert('✓ Cloud sync completed successfully!\nAll bills and data are up to date across all devices.');
            return true;
        } else {
            if (!user && (!window.FB_AUTH || !window.FB_AUTH.currentUser)) {
                updateSyncStatus(false, 'Cloud Auth Required • Tap Settings');
                alert('⚠️ Cloud Database Security Notice:\n\nDevice is not authorized to access the cloud database.\n\nPlease open Settings (⚙️) and enter your Firebase Admin Email & Password to authorize this device.');
                if (typeof window.openSettingsModal === 'function') window.openSettingsModal();
            } else {
                alert('⚠️ Cloud sync could not complete. Please check your internet connection and retry.');
            }
            return false;
        }
    } catch (err) {
        console.warn('Manual sync error:', err);
        const errStr = String(err?.message || err || '').toUpperCase();
        if (errStr.includes('PERMISSION') || errStr.includes('AUTH')) {
            updateSyncStatus(false, 'Cloud Auth Required • Tap Settings');
            alert('⚠️ Permission Denied by Cloud Database:\n\nPlease open Settings (⚙️) and enter your Firebase Admin Email & Password to authorize this device.');
            if (typeof window.openSettingsModal === 'function') window.openSettingsModal();
        } else {
            alert('⚠️ Cloud sync error: ' + (err.message || 'Please retry.'));
        }
        return false;
    }
}

export function handleSyncStatusClick() {
    const el = document.getElementById('syncStatus');
    const text = el ? (el.textContent || '') : '';
    if (text.includes('Update Required')) {
        if (typeof window !== 'undefined' && typeof window.forceAppUpdate === 'function') {
            window.forceAppUpdate();
        }
    } else if (text.includes('Auth') || text.includes('Security')) {
        if (typeof window.openSettingsModal === 'function') {
            window.openSettingsModal();
        }
    } else {
        manualCloudSync();
    }
}

export function downloadFullBackup() {
    const backup = {
        backupVersion: 2,
        app: 'FIA CLEAN & CARE',
        appVersion: APP_VERSION,
        createdAt: new Date().toISOString(),
        data: {
            products: state.products || [],
            cosProducts: state.cosProducts || [],
            customers: state.customers || [],
            purchases: state.purchases || [],
            expenses: state.expenses || [],
            cosPurchases: state.cosPurchases || [],
            cosSales: state.cosSales || [],
            packages: state.packages || [],
            demands: state.demands || [],
            orders: state.orders || [],
            orderNotes: state.orderNotes || [],
            stockReturns: state.stockReturns || [],
            clearedDayBookEntries: state.clearedDayBookEntries || [],
            dayBookOpeningBalance: state.dayBookOpeningBalance || 0,
            dayBookOpeningExpense: state.dayBookOpeningExpense || 0,
            appPin: state.appPin || "1234"
        }
    };
    const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `FIA_CLEAN_CARE_BACKUP_${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    alert('Backup file downloaded successfully.');
}

export function openBackupFilePicker(inputId) {
    const input = document.getElementById(inputId);
    if (!input) return;
    input.value = '';
    input.click();
}

export function restoreFullBackup(event) {
    const file = event.target.files && event.target.files[0];
    if (!file) return;
    const fileName = (file.name || '').toLowerCase();
    if (!fileName.endsWith('.json') && file.type && file.type !== 'application/json' && file.type !== 'text/json' && file.type !== 'text/plain') {
        alert('Please select a FIA CLEAN & CARE JSON backup file (.json).');
        event.target.value = '';
        return;
    }
    const reader = new FileReader();
    reader.onload = function(e) {
        try {
            const rawText = String(e.target.result || '').replace(/^\uFEFF/, '').trim();
            const backup = JSON.parse(rawText);
            const d = (backup && backup.data && typeof backup.data === 'object') ? backup.data : backup;
            const looksLikeFiaBackup = backup && (backup.app === 'FIA CLEAN & CARE' || backup.backupVersion !== undefined);
            const valid = d && typeof d === 'object' && looksLikeFiaBackup &&
                ['products', 'cosProducts', 'customers', 'purchases', 'expenses', 'cosPurchases', 'cosSales'].every(k => Array.isArray(d[k]));
            if (!valid) throw new Error('Invalid FIA CLEAN & CARE backup structure');
            if (!confirm('Restore this backup? Current data on this device and cloud will be replaced (a safety snapshot will be saved first).')) return;
            state.products = Array.isArray(d.products) ? d.products : [];
            state.cosProducts = Array.isArray(d.cosProducts) ? d.cosProducts : [];
            state.customers = Array.isArray(d.customers) ? d.customers : [];
            state.purchases = Array.isArray(d.purchases) ? d.purchases : [];
            state.expenses = Array.isArray(d.expenses) ? d.expenses : [];
            state.cosPurchases = Array.isArray(d.cosPurchases) ? d.cosPurchases : [];
            state.cosSales = Array.isArray(d.cosSales) ? d.cosSales : [];
            state.packages = Array.isArray(d.packages) ? d.packages : [];
            state.demands = Array.isArray(d.demands) ? d.demands : state.demands || [];
            state.orders = Array.isArray(d.orders) ? d.orders : state.orders || [];
            state.orderNotes = Array.isArray(d.orderNotes) ? d.orderNotes : state.orderNotes || [];
            state.stockReturns = Array.isArray(d.stockReturns) ? d.stockReturns : [];
            state.clearedDayBookEntries = Array.isArray(d.clearedDayBookEntries) ? d.clearedDayBookEntries : [];
            state.dayBookOpeningBalance = Number(d.dayBookOpeningBalance || 0);
            state.dayBookOpeningExpense = Number(d.dayBookOpeningExpense || 0);
            if (typeof d.appPin === 'string' && d.appPin) state.appPin = d.appPin;
            state.deletedRecordIds = new Set();
            state.archivedRecords = {};
            saveLocalStateSafely();
            syncToFirebase({ replaceAllLedger: true, skipInitialPullGuard: true });
            if (window.renderAll) window.renderAll();
            alert('Backup restored successfully!');
        } catch(err) {
            console.error(err);
            alert('Backup restore failed. Please select a valid FIA backup file.');
        } finally {
            event.target.value = '';
            const a = document.getElementById('backupFileInput');
            const b = document.getElementById('dayBookBackupFileInput');
            if (a) a.value = '';
            if (b) b.value = '';
        }
    };
    reader.readAsText(file);
}

// Window attachments for backward compatibility
if (typeof window !== 'undefined') {
    window.syncToFirebase = syncToFirebase;
    window.pullFromFirebase = pullFromFirebase;
    window.startRealtimeSync = startRealtimeSync;
    window.updateSyncStatus = updateSyncStatus;
    window.manualCloudSync = manualCloudSync;
    window.downloadFullBackup = downloadFullBackup;
    window.openBackupFilePicker = openBackupFilePicker;
    window.restoreFullBackup = restoreFullBackup;
    window.applyCloudData = applyCloudData;
    window.mergeInventoryProducts = mergeInventoryProducts;
    window.mergeCollection = mergeCollection;
    window.mergeCustomerBills = mergeCustomerBills;
    window.mergeCosSales = mergeCosSales;
    window.detectLocalUnsynced = detectLocalUnsynced;
    window.buildSyncPayload = buildSyncPayload;
    window.buildPerRecordDeltaPatch = buildPerRecordDeltaPatch;
    window.normalizeCloudSnapshotToCollections = normalizeCloudSnapshotToCollections;
    window.ensureDailyCloudBackup = ensureDailyCloudBackup;
    window.attachRealtimeListener = attachRealtimeListener;
    window.updateBillingFormDisplays = updateBillingFormDisplays;
    window.fetchDirectCloudData = fetchDirectCloudData;
    window.fetchDirectCloudMeta = fetchDirectCloudMeta;
    window.pushDirectCloudData = pushDirectCloudData;
    window.patchDirectCloudData = patchDirectCloudData;
    window.checkRemoteTimestampFast = checkRemoteTimestampFast;
    window.handleSyncStatusClick = handleSyncStatusClick;
}
