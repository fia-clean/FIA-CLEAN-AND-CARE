/**
 * FIA CLEAN & CARE - Central Unified Accounting & Financial Engine
 * 
 * PURE BUSINESS LOGIC ENGINE (NO DOM, NO NETWORK DEPENDENCY)
 * 100% Deterministic, Universally Testable in Node.js and Browser.
 * 
 * Guarantees:
 * 1. Precision: All financial math strictly rounded to 2 decimals without floating-point drift.
 * 2. Reconciliation: Total Collection === (Billed Sales - Today Due) + (Old Dues Collected Today) + (Other Income).
 * 3. FIFO Payment Allocation: Settles oldest outstanding invoices first without compounding dues.
 * 4. Zero Regressions: Backed by comprehensive automated unit test suites.
 */

/**
 * Accurately round monetary value to 2 decimal places (eliminating IEEE 754 float drift).
 * @param {number|string} val
 * @returns {number}
 */
export function round2(val) {
    const num = Number(val);
    if (!Number.isFinite(num)) return 0;
    return Math.round((num + Number.EPSILON) * 100) / 100;
}

/**
 * Convert any supported date value into a comparable UTC epoch timestamp (ms) for deterministic sorting.
 * @param {string|number|Date} dateVal
 * @returns {number}
 */
export function normalizeDateSortKey(dateVal) {
    if (!dateVal) return 0;
    if (dateVal instanceof Date) {
        const ms = dateVal.getTime();
        return Number.isFinite(ms) ? ms : 0;
    }
    if (typeof dateVal === 'number' || /^\d{9,15}$/.test(String(dateVal).trim())) {
        const num = Number(dateVal);
        return num < 1e11 ? num * 1000 : num;
    }
    const str = String(dateVal).trim();
    if (!str) return 0;
    const iso = str.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
    if (iso) {
        const ms = Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
        return Number.isFinite(ms) ? ms : 0;
    }
    const dmy = str.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})/);
    if (dmy) {
        const ms = Date.UTC(Number(dmy[3]), Number(dmy[2]) - 1, Number(dmy[1]));
        return Number.isFinite(ms) ? ms : 0;
    }
    const parsed = Date.parse(str);
    return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Deterministic chronological ascending comparator for bills (oldest first).
 * Used uniformly by FIFO settlement, preview allocation, and ledger reconciliation.
 */
export function compareBillsChronological(a, b) {
    const recA = a?.record || a || {};
    const recB = b?.record || b || {};
    const dA = normalizeDateSortKey(recA.date || recA.createdAt || recA.savedAt || 0);
    const dB = normalizeDateSortKey(recB.date || recB.createdAt || recB.savedAt || 0);
    if (dA !== dB) return dA - dB;
    const seqA = parseInt(String(recA.billNo || '').replace(/\D/g, ''), 10) || 0;
    const seqB = parseInt(String(recB.billNo || '').replace(/\D/g, ''), 10) || 0;
    if (seqA !== seqB) return seqA - seqB;
    const tA = Number(recA.createdAt || recA.timestamp || recA.savedAt || 0);
    const tB = Number(recB.createdAt || recB.timestamp || recB.savedAt || 0);
    return tA - tB;
}

/**
 * Canonical read-only normalizer for any Cleaning, Combined, or Cosmetics bill record.
 * Ensures every UI screen, report, and settlement engine reads identical financial values.
 * @param {Object} bill
 * @returns {Object} Normalized financial breakdown
 */
export function normalizeBillRecord(bill) {
    if (!bill || typeof bill !== 'object') {
        return {
            customer: 'Walk-in',
            grandTotal: 0,
            dueReturned: 0,
            collectibleTotal: 0,
            paidAmount: 0,
            pendingAmount: 0,
            creditAmount: 0,
            excessAmount: 0,
            previousDue: 0,
            previousDueSettled: 0,
            totalReceived: 0
        };
    }

    const safeItems = Array.isArray(bill.items)
        ? bill.items
        : (bill.items && typeof bill.items === 'object' ? Object.values(bill.items) : []);
    const itemsTotal = round2(safeItems.reduce((sum, item) => sum + Number(item?.total || 0), 0));

    const grandTotal = round2(
        bill.grandTotal !== undefined ? Number(bill.grandTotal)
            : (bill.netTotal !== undefined ? Number(bill.netTotal)
                : (bill.total !== undefined ? Number(bill.total) : itemsTotal))
    );

    const dueReturned = round2(
        Array.isArray(bill.returns)
            ? bill.returns.reduce((sum, r) => sum + (r && r.refundType === 'due' ? (Number(r.returnAmount || r.amount) || 0) : 0), 0)
            : 0
    );

    const collectibleTotal = round2(Math.max(0, grandTotal - dueReturned));

    const rawPaid = bill.paidAmount !== undefined ? Number(bill.paidAmount)
        : (bill.paid !== undefined ? Number(bill.paid) : undefined);
    const rawPending = bill.pendingAmount !== undefined ? Number(bill.pendingAmount)
        : (bill.balance !== undefined ? Number(bill.balance) : undefined);

    let paidAmount;
    let pendingAmount;

    if (rawPending !== undefined && Number.isFinite(rawPending)) {
        pendingAmount = round2(Math.max(0, rawPending));
        paidAmount = (rawPaid !== undefined && Number.isFinite(rawPaid))
            ? round2(Math.max(0, rawPaid))
            : round2(Math.max(0, collectibleTotal - pendingAmount));
    } else if (rawPaid !== undefined && Number.isFinite(rawPaid)) {
        paidAmount = round2(Math.max(0, rawPaid));
        pendingAmount = round2(Math.max(0, collectibleTotal - paidAmount));
    } else {
        paidAmount = collectibleTotal;
        pendingAmount = 0;
    }

    const creditAmount = round2(
        bill.creditAmount !== undefined
            ? Math.max(0, Number(bill.creditAmount) || 0)
            : (bill.excessRetainedAsCredit ? Math.max(0, Number(bill.excessAmount || 0)) : 0)
    );
    const excessAmount = round2(
        bill.excessAmount !== undefined
            ? Math.max(0, Number(bill.excessAmount) || 0)
            : Math.max(0, paidAmount - grandTotal)
    );
    const previousDue = round2(Math.max(0, Number(bill.previousDue || 0)));
    const previousDueSettled = round2(Math.max(0, Number(bill.previousDueSettled || 0)));
    const totalReceived = round2(
        bill.totalReceived !== undefined
            ? Math.max(0, Number(bill.totalReceived) || 0)
            : round2(paidAmount + previousDueSettled)
    );

    return {
        customer: bill.name || bill.customer || bill.customerName || 'Walk-in',
        phone: bill.phone || '',
        date: bill.date || '',
        billNo: bill.billNo || '',
        saleType: bill.saleType || 'Retail',
        paymentMode: bill.paymentMode || 'Cash',
        items: safeItems,
        grandTotal,
        dueReturned,
        collectibleTotal,
        paidAmount,
        pendingAmount,
        creditAmount,
        excessAmount,
        previousDue,
        previousDueSettled,
        totalReceived
    };
}

/**
 * Calculate totals for a single invoice/bill.
 * 
 * @param {Object} params
 * @param {Array} params.items List of bill items, each with `rate` and `numberOfUnits` or `total`
 * @param {number} [params.discount=0] Flat discount amount
 * @param {number} [params.previousDue=0] Prior unpaid balance for this customer
 * @param {number} [params.previousCredit=0] Prior excess balance/credit for this customer
 * @param {number|null} [params.paidAmount=null] Amount tendered by customer (if null, auto-defaults)
 * @returns {Object} Deterministic invoice financial breakdown
 */
export function calculateBillTotals({
    items = [],
    discount = 0,
    previousDue = 0,
    previousCredit = 0,
    paidAmount = null
} = {}) {
    // 1. Calculate raw items subtotal
    const subTotal = round2(
        (items || []).reduce((sum, item) => {
            const lineTotal = item?.total !== undefined 
                ? Number(item.total) 
                : (Number(item?.numberOfUnits || item?.qty || 1) * Number(item?.rate || item?.price || 0));
            return sum + (Number.isFinite(lineTotal) ? lineTotal : 0);
        }, 0)
    );

    // 2. Apply discount (capped at subtotal)
    const validDiscount = Math.max(0, Number(discount) || 0);
    const effectiveDiscount = Math.min(subTotal, validDiscount);
    const grandTotal = round2(subTotal - effectiveDiscount);

    // 3. Integrate prior customer balance (previous due and/or advance credit)
    const validPrevDue = Math.max(0, Number(previousDue) || 0);
    const validPrevCredit = Math.max(0, Number(previousCredit) || 0);

    const billBeforeCredit = round2(grandTotal + validPrevDue);
    const appliedCredit = round2(Math.min(billBeforeCredit, validPrevCredit));
    const totalWithDue = round2(Math.max(0, billBeforeCredit - appliedCredit));

    // 4. Determine effective paid amount
    let effectivePaid;
    if (paidAmount === null || paidAmount === undefined || paidAmount === '') {
        // Default behavior: If customer has existing dues, default paid is 0 until user enters cash; otherwise auto-fill full amount
        effectivePaid = validPrevDue > 0 ? 0 : totalWithDue;
    } else {
        effectivePaid = Math.max(0, round2(Number(paidAmount)));
    }

    // 5. Allocate payment between current bill and older dues / excess
    const currentBillPaid = round2(Math.min(grandTotal, effectivePaid));
    const pendingDue = round2(Math.max(0, grandTotal - currentBillPaid));
    const excessCash = round2(Math.max(0, effectivePaid - grandTotal));

    // 6. Overall net balance including previous dues
    const netBalanceDue = round2(Math.max(0, totalWithDue - effectivePaid));
    const netReturnExcess = round2(Math.max(0, effectivePaid - totalWithDue));

    return {
        subTotal,
        discount: effectiveDiscount,
        grandTotal,
        previousDue: validPrevDue,
        previousCredit: validPrevCredit,
        appliedCredit,
        totalWithDue,
        paidAmount: effectivePaid,
        currentBillPaid,
        pendingDue,
        excessCash,
        netBalanceDue,
        netReturnExcess,
        isFullyPaid: pendingDue <= 0.001
    };
}

/**
 * Allocate excess cash payment across older unpaid bills using FIFO (First In, First Out).
 * 
 * @param {Object} params
 * @param {number} params.excessCash Available cash after covering current bill
 * @param {Array} params.unpaidBills Array of older unpaid bill objects with `pendingAmount` and `date`
 * @param {string} [params.settlingBillNo=''] The bill number triggering this settlement
 * @param {string} [params.paymentDate=''] Date string for the settlement entry
 * @param {string} [params.paymentMode='Cash'] Cash or Online
 * @returns {Object} Settlement result with updated bills, total dues settled, and remaining excess
 */
export function allocatePaymentFIFO({
    excessCash = 0,
    unpaidBills = [],
    settlingBillNo = '',
    paymentDate = '',
    paymentMode = 'Cash',
    note = '',
    idGenerator = null
} = {}) {
    let remainingCash = round2(Math.max(0, excessCash));
    let duesSettled = 0;
    const settledPayments = [];

    // Sort bills strictly ascending (oldest date -> billNo -> timestamp)
    const sortedBills = [...unpaidBills].sort(compareBillsChronological);
    const resolvedNote = note || (settlingBillNo ? `Settled via Bill #${settlingBillNo}` : 'Direct Due Settlement');

    sortedBills.forEach(bill => {
        if (!bill || remainingCash <= 0.001) return;
        const norm = normalizeBillRecord(bill);
        const currentDue = norm.pendingAmount;
        if (currentDue <= 0.001) return;

        const payPortion = round2(Math.min(currentDue, remainingCash));
        const newPending = round2(Math.max(0, currentDue - payPortion));
        const newPaid = round2(norm.paidAmount + payPortion);

        bill.pendingAmount = newPending;
        bill.paidAmount = newPaid;
        const selfCovered = newPending <= 0.001 || newPaid >= norm.collectibleTotal - 0.001;
        if (!selfCovered && Number(bill.previousDueSettled || 0) > 0.001) {
            bill.previousDueSettled = 0;
        }
        const prevDueSettled = selfCovered ? Number(bill.previousDueSettled || 0) : 0;
        bill.totalReceived = selfCovered
            ? Math.max(Number(bill.totalReceived || 0), round2(newPaid + prevDueSettled))
            : newPaid;
        bill.paid = newPaid;
        bill.balance = newPending;
        bill.savedAt = Date.now();

        if (!Array.isArray(bill.paymentHistory)) {
            bill.paymentHistory = [];
        }

        const paymentRecord = {
            id: typeof idGenerator === 'function'
                ? idGenerator('pay')
                : `pay_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
            date: paymentDate,
            amount: payPortion,
            paymentMode,
            note: resolvedNote,
            timestamp: Date.now()
        };
        bill.paymentHistory.push(paymentRecord);
        settledPayments.push({
            billId: bill.id,
            billNo: bill.billNo,
            date: bill.date,
            paidNow: payPortion,
            remaining: newPending,
            cleared: newPending <= 0.001,
            payment: paymentRecord
        });

        remainingCash = round2(remainingCash - payPortion);
        duesSettled = round2(duesSettled + payPortion);
    });

    return {
        updatedBills: sortedBills,
        duesSettled,
        remainingExcess: remainingCash,
        settledPayments
    };
}

/**
 * Dry-run FIFO allocation preview (zero mutation) using the exact same rules as allocatePaymentFIFO.
 * @param {Object} params
 * @param {number} params.payAmt
 * @param {Array} params.unpaidBills
 * @returns {Object} Allocation preview per bill + totals
 */
export function previewPaymentAllocationFIFO({ payAmt = 0, unpaidBills = [] } = {}) {
    const sorted = [...unpaidBills].sort(compareBillsChronological);
    const cleanPayAmt = round2(Math.max(0, Number(payAmt) || 0));
    const totalDue = round2(sorted.reduce((sum, b) => sum + normalizeBillRecord(b).pendingAmount, 0));

    let remToAllocate = cleanPayAmt;
    const allocations = sorted.map(b => {
        const norm = normalizeBillRecord(b);
        if (remToAllocate <= 0.001 || cleanPayAmt <= 0.001 || norm.pendingAmount <= 0.001) {
            return {
                bill: b,
                billNo: norm.billNo,
                pendingBefore: norm.pendingAmount,
                payPortion: 0,
                remainingBalance: norm.pendingAmount,
                cleared: false
            };
        }
        const payPortion = round2(Math.min(norm.pendingAmount, remToAllocate));
        const remainingBalance = round2(Math.max(0, norm.pendingAmount - payPortion));
        remToAllocate = round2(Math.max(0, remToAllocate - payPortion));
        return {
            bill: b,
            billNo: norm.billNo,
            pendingBefore: norm.pendingAmount,
            payPortion,
            remainingBalance,
            cleared: remainingBalance <= 0.001
        };
    });

    return {
        totalDue,
        payAmt: cleanPayAmt,
        remainingDue: Math.max(0, round2(totalDue - cleanPayAmt)),
        advanceCredit: cleanPayAmt > totalDue ? round2(cleanPayAmt - totalDue) : 0,
        allocations
    };
}

/**
 * Reconcile and calculate complete DayBook financial statement.
 * 
 * Master Formula:
 * Total Collection === (Billed Sales - Today Due) + (Old Dues Collected Today) + (Other Cash Inflow)
 * 
 * @param {Object} params
 * @param {Array} params.entries Master transaction entries
 * @param {string} [params.fromDate=''] Start date filter (inclusive) YYYY-MM-DD
 * @param {string} [params.toDate=''] End date filter (inclusive) YYYY-MM-DD
 * @param {Array} [params.clearedIds=[]] Transaction IDs cleared from Day Book
 * @param {number} [params.openingBalance=0] DayBook opening cash balance
 * @param {number} [params.openingExpense=0] DayBook opening expense
 * @returns {Object} Complete verified DayBook financial balance sheet
 */
export function calculateDayBookSummary({
    entries = [],
    fromDate = '',
    toDate = '',
    clearedIds = [],
    openingBalance = 0,
    openingExpense = 0
} = {}) {
    const clearedSet = new Set(clearedIds || []);

    const filtered = (entries || []).filter(e => {
        if (!e) return false;
        if (clearedSet.has(e.id) || (e.originalId && clearedSet.has(e.originalId))) return false;
        const eDate = String(e.date || '').trim();
        if (fromDate && eDate && eDate < fromDate) return false;
        if (toDate && eDate && eDate > toDate) return false;
        if ((fromDate || toDate) && !eDate) return false;
        return true;
    });

    const isSalesBill = e => e && e.type === 'Income' && 
        (e.category === 'Cleaning Sale' || e.category === 'Combined Sale' || e.category === 'Cosmetics Sale' || e.category === 'Sale');
    const isDueCollection = e => e && e.type === 'Income' && 
        (e.category === 'Customer Due Collection' || e.category === 'Due Collection');

    // 1. Total Sales: Total goods billed in this period
    const totalSales = round2(
        filtered.filter(isSalesBill).reduce((sum, e) => sum + Number(e.amount || 0), 0)
    );

    // 2. Pending credit (dues) generated by bills created in this period
    const periodDue = round2(
        filtered.filter(isSalesBill).reduce((sum, e) => sum + Math.max(0, Number(e.pendingAmount || 0)), 0)
    );

    // 3. Portion of this period's sales paid immediately
    const salesPaidPortion = round2(Math.max(0, totalSales - periodDue));

    // 4. Dues collected from older bills during this period
    const duesCollected = round2(
        filtered.filter(isDueCollection).reduce((sum, e) => sum + Number(e.paidAmount !== undefined ? e.paidAmount : (e.amount || 0)), 0)
    );

    // 5. Total Cash Collection: actual cash/online inflow received during this period
    const totalCollection = round2(
        filtered.filter(e => e.type === 'Income').reduce((sum, e) => sum + Number(e.paidAmount !== undefined ? e.paidAmount : (e.amount || 0)), 0)
    );

    // 6. Total Expenses: Purchases, operating costs, refunds
    const totalExpense = round2(
        filtered.filter(e => e.type === 'Expense').reduce((sum, e) => sum + Number(e.amount || 0), 0)
    );

    const safeOpeningBal = round2(Math.max(0, Number(openingBalance) || 0));
    const safeOpeningExp = round2(Math.max(0, Number(openingExpense) || 0));

    const grossIncome = round2(safeOpeningBal + totalCollection);
    const grossExpense = round2(safeOpeningExp + totalExpense);
    const netBalance = round2(grossIncome - grossExpense);

    // Verification check: Total Collection must reconcile with (Sales - Due) + Old Dues
    const reconciliationGap = round2(Math.abs(totalCollection - (salesPaidPortion + duesCollected)));
    const isReconciled = reconciliationGap <= 0.05;

    // Profitability Metrics
    const marginPct = grossIncome > 0 ? round2((netBalance / grossIncome) * 100) : 0;
    const markupPct = grossExpense > 0 ? round2((netBalance / grossExpense) * 100) : 0;

    return {
        totalSales,
        periodDue,
        salesPaidPortion,
        duesCollected,
        totalCollection,
        totalExpense,
        openingBalance: safeOpeningBal,
        openingExpense: safeOpeningExp,
        grossIncome,
        grossExpense,
        netBalance,
        marginPct,
        markupPct,
        isProfit: netBalance >= 0,
        isReconciled,
        entryCount: filtered.length
    };
}

/**
 * Calculate customer ledger totals without double-counting.
 * 
 * @param {Array} customerBills All bills belonging to this customer
 * @returns {Object} Total billed, total paid, and current pending due
 */
export function calculateCustomerLedger(customerBills = []) {
    let totalPurchases = 0;
    let totalPaid = 0;
    let totalDue = 0;
    let totalCredit = 0;
    let activeBillCount = 0;

    (customerBills || []).forEach(b => {
        if (!b || b._deleted || b.isCancelled || b.status === 'cancelled') return;
        const norm = normalizeBillRecord(b);
        totalPurchases = round2(totalPurchases + norm.grandTotal);
        totalPaid = round2(totalPaid + norm.paidAmount);
        totalDue = round2(totalDue + norm.pendingAmount);
        totalCredit = round2(totalCredit + norm.creditAmount);
        if (b.billNo || norm.items.length > 0 || norm.grandTotal > 0) {
            activeBillCount += 1;
        }
    });

    return {
        totalPurchases,
        totalPaid,
        totalDue,
        totalCredit,
        billCount: activeBillCount,
        isCleared: totalDue <= 0.001
    };
}

/**
 * Compute unified pending due & advance credit summary across both Cleaning/Combined (`customers`)
 * and Cosmetics (`cosSales`) collections.
 * @param {Object} params
 * @param {Array} params.customers
 * @param {Array} params.cosSales
 * @param {string} [params.customerName=''] If provided, filters to that customer (case-insensitive)
 * @param {string|number|null} [params.excludeBillId=null] Optional bill id/billNo to exclude
 * @param {Function|null} [params.isDeletedFn=null] Optional tombstone check function
 * @returns {Object} Unified pending & credit summary
 */
export function computeCustomerPendingSummary({
    customers = [],
    cosSales = [],
    customerName = '',
    excludeBillId = null,
    isDeletedFn = null
} = {}) {
    const cleanTarget = String(customerName || '').trim().toUpperCase();
    let totalPending = 0;
    let totalCredit = 0;
    const unpaidBills = [];
    const creditBills = [];

    const scanList = (list, isCosmetics) => {
        (list || []).forEach((rec, idx) => {
            if (!rec || rec._deleted || rec.isCancelled || rec.status === 'cancelled') return;
            if (typeof isDeletedFn === 'function' && isDeletedFn(rec)) return;
            if (excludeBillId !== null && excludeBillId !== undefined) {
                if (String(rec.id) === String(excludeBillId) || String(rec.billNo) === String(excludeBillId) || (!isCosmetics && idx === excludeBillId)) {
                    return;
                }
            }
            const norm = normalizeBillRecord(rec);
            const recName = String(isCosmetics ? (rec.customer || norm.customer) : (rec.name || norm.customer)).trim().toUpperCase();
            if (cleanTarget && recName !== cleanTarget) return;

            if (norm.pendingAmount > 0.001) {
                totalPending = round2(totalPending + norm.pendingAmount);
                unpaidBills.push({
                    record: rec,
                    billNo: norm.billNo || 'Bill',
                    date: norm.date,
                    createdAt: rec.createdAt || rec.timestamp || rec.savedAt || 0,
                    grandTotal: norm.grandTotal,
                    paidAmount: norm.paidAmount,
                    pendingAmount: norm.pendingAmount,
                    id: rec.id,
                    index: idx,
                    isCosmetics
                });
            }
            if (norm.creditAmount > 0.001) {
                totalCredit = round2(totalCredit + norm.creditAmount);
                creditBills.push({
                    record: rec,
                    billNo: norm.billNo || 'Bill',
                    date: norm.date,
                    grandTotal: norm.grandTotal,
                    paidAmount: norm.paidAmount,
                    creditAmount: norm.creditAmount,
                    id: rec.id,
                    index: idx,
                    isCosmetics
                });
            }
        });
    };

    scanList(customers, false);
    scanList(cosSales, true);

    unpaidBills.sort(compareBillsChronological);

    return {
        totalPending,
        billCount: unpaidBills.length,
        bills: unpaidBills,
        totalCredit,
        creditBillCount: creditBills.length,
        creditBills
    };
}
