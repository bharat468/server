import { prisma } from '../../config/database.config.js';
import { getUserScope } from '../../common/utils/scopeHelper.js';

export class ReportsService {
  /**
   * Helper to build property scoping clause
   */
  async getScopedPropertyWhere(user) {
    const scope = await getUserScope(user);

    if (scope.isSuperAdmin) {
      return {};
    }

    if (scope.orgIds.length === 0 && !user?.id) {
      return { id: '__no_access__' };
    }

    const where = {
      OR: [
        { organizationId: { in: scope.orgIds } },
        { ownerId: user.id },
        { createdById: user.id },
      ],
    };

    if (scope.propertyScope.length > 0) {
      where.id = { in: scope.propertyScope };
    }

    return where;
  }

  /**
   * ==========================================================================
   * 1. getMonthlyRentCollections({ month, propertyId }, user)
   * ==========================================================================
   * BRD Section 25.1 — Monthly Rent Collection Report:
   * Function Purpose:
   * Kisi specific billing month (ya all months) aur property ke liye rent collections calculate karta hai.
   * 
   * Calculations & Metrics:
   * 1. totalCollected = sum of all 'PAID' payments.
   * 2. totalPending = sum of all 'PENDING' payments.
   * 3. totalOverdue = sum of all 'OVERDUE' payments.
   * 4. totalExpected = totalCollected + totalPending + totalOverdue.
   * 5. collectionRate = Math.round((totalCollected / totalExpected) * 100)% (handles zero expected).
   * 6. Multi-Tenant: Sirf user ke authorized organization/properties ka data include hota hai.
   * 
   * @param {{ month?: string, propertyId?: string }} filters
   * @param {Object} user - Authenticated user context
   * @returns {Promise<{ summary: Object, items: Array }>}
   */
  async getMonthlyRentCollections({ month, propertyId }, user) {
    const whereProperty = await this.getScopedPropertyWhere(user);

    const wherePayment = {
      property: propertyId ? { AND: [whereProperty, { id: propertyId }] } : whereProperty,
    };

    if (month && month.trim()) {
      wherePayment.month = month.trim();
    }

    const payments = await prisma.payment.findMany({
      where: wherePayment,
      select: {
        id: true,
        month: true,
        propertyId: true,
        amount: true,
        status: true,
        paidOn: true,
        createdAt: true,
        tenant: { select: { name: true, phone: true, email: true } },
        property: { select: { title: true, city: true, address: true } },
      },
      orderBy: [{ month: 'desc' }, { createdAt: 'desc' }],
    });

    const totalsByStatus = new Map([
      ['PAID', { amount: 0, count: 0 }],
      ['PENDING', { amount: 0, count: 0 }],
      ['OVERDUE', { amount: 0, count: 0 }],
    ]);

    const items = payments.map((p) => {
      const amount = Number(p.amount || 0);
      const totals = totalsByStatus.get(p.status);
      if (totals) {
        totals.amount += amount;
        totals.count += 1;
      }

      return {
        id: p.id,
        receiptNo: `REC-${p.id.slice(-6).toUpperCase()}`,
        month: p.month,
        tenantName: p.tenant?.name || 'Tenant',
        tenantPhone: p.tenant?.phone || 'N/A',
        tenantEmail: p.tenant?.email || 'N/A',
        propertyId: p.propertyId,
        propertyTitle: p.property?.title || 'Unknown Property',
        propertyCity: p.property?.city || 'N/A',
        propertyAddress: p.property?.address || 'N/A',
        amount,
        status: p.status,
        paidOn: p.paidOn ? p.paidOn.toISOString() : null,
        createdAt: p.createdAt.toISOString(),
      };
    });

    const { amount: totalCollected, count: paidCount } = totalsByStatus.get('PAID');
    const { amount: totalPending, count: pendingCount } = totalsByStatus.get('PENDING');
    const { amount: totalOverdue, count: overdueCount } = totalsByStatus.get('OVERDUE');
    const totalExpected = totalCollected + totalPending + totalOverdue;
    const collectionRate = totalExpected > 0 ? Math.round((totalCollected / totalExpected) * 100) : 0;

    return {
      summary: {
        filterMonth: month || 'ALL',
        filterPropertyId: propertyId || 'ALL',
        totalCollected,
        totalPending,
        totalOverdue,
        totalExpected,
        collectionRate,
        totalTransactions: payments.length,
        paidCount,
        pendingCount,
        overdueCount,
      },
      items,
    };
  }

  /**
   * ==========================================================================
   * 2. getDefaultersReport(user)
   * ==========================================================================
   * BRD Section 25.2 — Pending Defaulters Ledger:
   * Function Purpose:
   * Sabhi tenants ki overdue aur pending payments ko scan karke rank-ordered defaulters list banata hai.
   * 
   * Calculations & Logic:
   * 1. RentSchedules aur Payment records dono se unpaid entries combine karta hai.
   * 2. daysOverdue = today - dueDate.
   * 3. totalOutstanding = baseAmount + penaltyAmount.
   * 4. Sorting: Highest days overdue aur highest outstanding amount wale defaulters sabse upar sort hote hain.
   * 
   * @param {Object} user - Authenticated user context
   * @returns {Promise<{ summary: Object, items: Array }>}
   */
  async getDefaultersReport(user) {
    const whereProperty = await this.getScopedPropertyWhere(user);

    // 1. Fetch pending & overdue payments
    const payments = await prisma.payment.findMany({
      where: {
        property: whereProperty,
        status: { in: ['PENDING', 'OVERDUE'] },
      },
      include: {
        tenant: true,
        property: true,
      },
      orderBy: { createdAt: 'desc' },
    });

    // 2. Fetch pending & overdue rent schedules from leases
    const schedules = await prisma.rentSchedule.findMany({
      where: {
        status: { in: ['DUE', 'OVERDUE', 'PARTIALLY_PAID'] },
        lease: {
          property: whereProperty,
        },
      },
      include: {
        lease: {
          include: {
            property: true,
            unit: true,
            tenant: {
              select: { id: true, name: true, mobile: true, email: true },
            },
            rentRule: true,
          },
        },
      },
      orderBy: { dueDate: 'asc' },
    });

    const now = new Date();
    const defaultersMap = new Map();

    // Process Rent Schedules
    for (const s of schedules) {
      const lease = s.lease;
      const dueDate = new Date(s.dueDate);
      const diffTime = Math.max(0, now.getTime() - dueDate.getTime());
      const daysOverdue = Math.floor(diffTime / (1000 * 60 * 60 * 24));

      const key = `${lease.tenantId}_${lease.propertyId}_${s.period}`;
      const baseAmount = Math.max(0, Number(s.amount || 0) - Number(s.paidAmount || 0));
      const penaltyAmount = Number(s.penaltyAmount || 0);

      defaultersMap.set(key, {
        id: s.id,
        source: 'LEASE_SCHEDULE',
        tenantName: lease.tenant?.name || 'Tenant',
        tenantPhone: lease.tenant?.mobile || 'N/A',
        tenantEmail: lease.tenant?.email || 'N/A',
        propertyId: lease.propertyId,
        propertyTitle: lease.property?.title || 'Unknown Property',
        unitNumber: lease.unit?.unitNumber || 'Main Unit',
        month: s.period,
        dueDate: s.dueDate.toISOString().split('T')[0],
        daysOverdue,
        baseAmount,
        penaltyAmount,
        totalOutstanding: baseAmount + penaltyAmount,
        status: daysOverdue > (lease.rentRule?.graceDays || 0) ? 'OVERDUE' : s.status,
      });
    }

    // Process Payments (merge or add)
    for (const p of payments) {
      const key = `${p.tenantId}_${p.propertyId}_${p.month}`;
      if (!defaultersMap.has(key)) {
        // Approximate due date as 5th of that billing month
        const [year, month] = (p.month || '2026-10').split('-').map(Number);
        const approxDueDate = new Date(year, (month || 1) - 1, 5);
        const diffTime = Math.max(0, now.getTime() - approxDueDate.getTime());
        const daysOverdue = Math.floor(diffTime / (1000 * 60 * 60 * 24));

        defaultersMap.set(key, {
          id: p.id,
          source: 'PAYMENT_RECORD',
          tenantName: p.tenant?.name || 'Tenant',
          tenantPhone: p.tenant?.phone || 'N/A',
          tenantEmail: p.tenant?.email || 'N/A',
          propertyId: p.propertyId,
          propertyTitle: p.property?.title || 'Unknown Property',
          unitNumber: 'Primary Unit',
          month: p.month,
          dueDate: approxDueDate.toISOString().split('T')[0],
          daysOverdue,
          baseAmount: Number(p.amount || 0),
          penaltyAmount: daysOverdue > 5 ? Math.min(2000, daysOverdue * 100) : 0,
          totalOutstanding: Number(p.amount || 0) + (daysOverdue > 5 ? Math.min(2000, daysOverdue * 100) : 0),
          status: p.status,
        });
      }
    }

    const items = Array.from(defaultersMap.values()).sort(
      (a, b) => b.daysOverdue - a.daysOverdue || b.totalOutstanding - a.totalOutstanding
    );

    const totalOverdueAmount = items.reduce((acc, d) => acc + d.baseAmount, 0);
    const totalPenaltyAccrued = items.reduce((acc, d) => acc + d.penaltyAmount, 0);
    const totalOutstanding = items.reduce((acc, d) => acc + d.totalOutstanding, 0);

    return {
      summary: {
        totalDefaulters: items.length,
        totalOverdueAmount,
        totalPenaltyAccrued,
        totalOutstanding,
      },
      items,
    };
  }

  /**
   * ==========================================================================
   * 3. getPropertyProfitAndLossReport(user)
   * ==========================================================================
   * BRD Section 25.3 — Property-wise Profit & Loss / Expense Report:
   * Function Purpose:
   * Har property asset ka revenue, pending rent, maintenance expenses, aur net operating profit calculate karta hai.
   * 
   * Financial Formulas:
   * 1. grossIncome = sum of 'PAID' payments for that property.
   * 2. pendingReceivables = sum of 'PENDING' + 'OVERDUE' payments.
   * 3. totalExpenses = sum of estimatedCost for all maintenance tickets.
   * 4. netProfit = grossIncome - totalExpenses.
   * 5. profitMargin = grossIncome > 0 ? Math.round((netProfit / grossIncome) * 100) : (netProfit < 0 ? -100 : 0)%.
   * 6. Occupancy Stats: totalUnits, occupiedUnits, vacantUnits.
   * 
   * @param {Object} user - Authenticated user context
   * @returns {Promise<{ summary: Object, items: Array }>}
   */
  async getPropertyProfitAndLossReport(user) {
    const whereProperty = await this.getScopedPropertyWhere(user);

    // 1. Fetch properties
    const properties = await prisma.property.findMany({
      where: whereProperty,
      select: {
        id: true,
        title: true,
        address: true,
        city: true,
        status: true,
        rent: true,
        units: { select: { status: true } },
        payments: {
          where: { status: { in: ['PAID', 'PENDING', 'OVERDUE'] } },
          select: { status: true, amount: true },
        },
        maintenanceRequests: { select: { cost: true, status: true } },
      },
      orderBy: { title: 'asc' },
    });

    let portfolioRevenue = 0;
    let portfolioPending = 0;
    let portfolioExpenses = 0;

    const items = properties.map((prop) => {
      let collectedIncome = 0;
      let pendingReceivables = 0;
      for (const payment of prop.payments) {
        const amount = Number(payment.amount || 0);
        if (payment.status === 'PAID') {
          collectedIncome += amount;
        } else {
          pendingReceivables += amount;
        }
      }

      // Maintenance expenses (cost accrued on all maintenance tickets)
      const maintenanceCost = prop.maintenanceRequests.reduce(
        (acc, m) => acc + Number(m.cost || 0),
        0
      );

      const netProfit = collectedIncome - maintenanceCost;
      const profitMargin =
        collectedIncome > 0
          ? Math.round((netProfit / collectedIncome) * 1000) / 10
          : maintenanceCost > 0
          ? -100
          : 0;

      portfolioRevenue += collectedIncome;
      portfolioPending += pendingReceivables;
      portfolioExpenses += maintenanceCost;

      const occupiedUnits = prop.units.filter((u) => u.status === 'OCCUPIED').length;
      const totalUnits = Math.max(prop.units.length, 1);

      return {
        propertyId: prop.id,
        propertyTitle: prop.title,
        address: prop.address,
        city: prop.city,
        status: prop.status,
        monthlyRentBase: Number(prop.rent || 0),
        totalUnits,
        occupiedUnits,
        vacantUnits: totalUnits - occupiedUnits,
        grossIncome: collectedIncome,
        pendingReceivables,
        totalExpenses: maintenanceCost,
        netProfit,
        profitMargin,
        maintenanceTicketsCount: prop.maintenanceRequests.length,
        resolvedTicketsCount: prop.maintenanceRequests.filter(
          (m) => m.status === 'RESOLVED' || m.status === 'CLOSED'
        ).length,
      };
    });

    const netOperatingIncome = portfolioRevenue - portfolioExpenses;
    const portfolioMargin =
      portfolioRevenue > 0
        ? Math.round((netOperatingIncome / portfolioRevenue) * 1000) / 10
        : portfolioExpenses > 0
        ? -100
        : 0;

    return {
      summary: {
        totalProperties: properties.length,
        portfolioRevenue,
        portfolioPending,
        portfolioExpenses,
        netOperatingIncome,
        portfolioMargin,
      },
      items,
    };
  }
}

export const reportsService = new ReportsService();
