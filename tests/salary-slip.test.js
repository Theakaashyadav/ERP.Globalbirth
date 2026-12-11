const assert = require("node:assert/strict");
const Module = require("node:module");
const test = require("node:test");
const data = require("../src/server/services/salary-slip-data");

function fixture(initial = []) {
  const slips = structuredClone(initial), profiles = [];
  let writes = 0, connections = 0, nextId = initial.length;
  const employees = [{ employeeId: "EMP1", fullName: "Asha Sharma", address: "Noida", department: "Sales", designation: "Executive", salary: 45000, joiningDate: "2025-04-15" }, { employeeId: "EMP2", fullName: "Vijay Singh", salary: 20000 }];
  const match = (item, filter) => Object.entries(filter).every(([key, value]) => {
    if (key === "$or") return value.some(condition => match(item, condition));
    const actual = key.split(".").reduce((object, part) => object?.[part], item);
    return value && typeof value === "object" && "$exists" in value ? (actual !== undefined) === value.$exists : actual === value;
  });
  const query = run => ({ sort() { return this; }, async lean() { return structuredClone(run()); } });
  const model = rows => ({
    init: async () => {},
    find: filter => query(() => rows.filter(row => match(row, filter)).slice().reverse()),
    findOne: filter => query(() => rows.find(row => match(row, filter)) || null),
    async deleteOne(filter) {
      const index = rows.findIndex(row => match(row, filter));
      if (index < 0) return { deletedCount: 0 };
      rows.splice(index, 1);
      writes++;
      return { deletedCount: 1 };
    },
    findOneAndUpdate(filter, update, options = {}) {
      return query(() => {
        let item = rows.find(row => match(row, filter));
        if (!item && options.upsert) {
          item = { _id: String(++nextId).padStart(24, "0"), ...filter, ...update.$setOnInsert };
          rows.push(item); writes++;
        }
        if (item && update.$set) { Object.assign(item, update.$set); writes++; }
        return item || null;
      });
    }
  });
  const salaryModel = model(slips), profileModel = model(profiles);
  // Mongoose queries are thenable even when lean() is not requested.
  const originalUpdate = profileModel.findOneAndUpdate;
  profileModel.findOneAndUpdate = (...args) => originalUpdate(...args).lean();
  const originalLoad = Module._load;
  const servicePath = require.resolve("../src/server/services/salary-slip.service");
  delete require.cache[servicePath];
  Module._load = function(request, parent, isMain) {
    if (parent?.filename === servicePath) {
      if (request === "../models/SalarySlip") return salaryModel;
      if (request === "../models/SalaryProfile") return profileModel;
      if (request === "../models/Employee") return model(employees);
      if (request === "../db/connection") return { connectDatabase: async () => { connections++; } };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  let service;
  try { service = require(servicePath); } finally { Module._load = originalLoad; }
  const payload = (overrides = {}) => ({ employeeId: "EMP1", month: 1, year: 2027, values: { empCode: "EMP1", empName: "Asha Sharma", basic: "45000.10", epf: "100.10", employeeAddress: "Sector 62, Noida" }, customDeductions: [{ label: "Food recovery", amount: "200.25" }], ...overrides });
  return { service, slips, profiles, payload, writes: () => writes, connections: () => connections };
}

test("employee details seed the first slip; future months reuse edits without copying deductions", async () => {
  const { service, payload, profiles } = fixture();
  let workspace = await service.getSalarySlipWorkspace({ employeeId: "EMP1", month: 1, year: 2027 });
  assert.equal(workspace.data.slip, null);
  assert.equal(workspace.data.defaults.values.empName, "Asha Sharma");
  assert.equal(workspace.data.defaults.values.basic, "45000");
  assert.equal(workspace.data.defaults.values.employeeAddress, "Noida");
  const saved = await service.saveSalarySlip(payload());
  assert.equal(saved.success, true);
  assert.equal(saved.data.totals.netPay, 44699.75);
  assert.equal(profiles.length, 1);
  assert.equal(profiles[0].values.employeeAddress, "Sector 62, Noida");
  assert.equal(profiles[0].values.epf, undefined);
  workspace = await service.getSalarySlipWorkspace({ employeeId: "EMP1", month: 2, year: 2027 });
  assert.equal(workspace.data.defaults.values.employeeAddress, "Sector 62, Noida");
  assert.equal(workspace.data.defaults.values.basic, "45000.10");
  assert.equal(workspace.data.defaults.values.paidDays, "28");
  assert.equal(workspace.data.defaults.values.epf, "");
  assert.deepEqual(workspace.data.defaults.customDeductions, []);
  const original = await service.getSalarySlipWorkspace({ employeeId: "EMP1", month: 1, year: 2027 });
  assert.equal(original.data.slip.id, saved.data.id);
  assert.equal(original.data.slip.customDeductions[0].amount, 200.25);
  const other = await service.getSalarySlipWorkspace({ employeeId: "EMP2", month: 2, year: 2027 });
  assert.equal(other.data.defaults.values.empName, "Vijay Singh");
  assert.deepEqual(other.data.history, []);
});

test("saved slips update in place, and a new month preserves the previous month's salary", async () => {
  const { service, payload, slips } = fixture();
  const first = await service.saveSalarySlip(payload());
  const edit = await service.saveSalarySlip(payload({ slipId: first.data.id, customDeductions: [{ label: "Recovery", amount: 500 }] }));
  assert.equal(edit.data.id, first.data.id);
  assert.equal(edit.data.totals.netPay, 44400);
  const next = await service.saveSalarySlip(payload({ month: 2, customDeductions: [] }));
  assert.notEqual(next.data.id, first.data.id);
  assert.equal(slips.length, 2);
  assert.equal(slips[0].customDeductions[0].amount, 500);
});

test("duplicate and simultaneous generation keep one saved slip without overwriting it", async () => {
  const { service, payload, slips } = fixture();
  const results = await Promise.all([service.saveSalarySlip(payload()), service.saveSalarySlip(payload({ customDeductions: [] }))]);
  assert.equal(slips.length, 1);
  assert.equal(results[0].data.id, results[1].data.id);
  assert.equal(slips[0].customDeductions[0].amount, 200.25);
  const duplicate = await service.saveSalarySlip(payload({ customDeductions: [] }));
  assert.equal(duplicate.data.customDeductions[0].amount, 200.25);
});

test("old slips reopen by employee code and month, retaining their values and removed fields", async () => {
  const legacy = { _id: "000000000000000000000009", slipNumber: "SAL-OLD", values: { empCode: "EMP1", empName: "Saved name", monthYear: "Sep-2026", basic: "100", advance: "25" }, removedFields: ["loan"], totals: { netPay: 75 } };
  const { service, payload, slips } = fixture([legacy]);
  const workspace = await service.getSalarySlipWorkspace({ employeeId: "EMP1", month: 9, year: 2026 });
  assert.equal(workspace.data.slip.id, legacy._id);
  assert.equal(workspace.data.slip.values.advance, "25");
  assert.deepEqual(workspace.data.slip.removedFields, ["loan"]);
  assert.equal(workspace.data.defaults.values.employeeAddress, "Noida");
  const updated = await service.saveSalarySlip(payload({ slipId: legacy._id, month: 9, year: 2026 }));
  assert.equal(updated.success, true);
  assert.equal(slips.length, 1);
  assert.equal(slips[0].periodKey, "EMP1:2026-09");
});

test("slips cannot move between employees or months", async () => {
  const { service, payload } = fixture();
  const saved = await service.saveSalarySlip(payload());
  const crossEmployee = await service.saveSalarySlip(payload({ slipId: saved.data.id, employeeId: "EMP2" }));
  assert.equal(crossEmployee.success, false);
  const crossMonth = await service.saveSalarySlip(payload({ slipId: saved.data.id, month: 2 }));
  assert.equal(crossMonth.success, false);
});

test("deleting one slip preserves other salary slips and employee defaults, and permits recreation", async () => {
  const { service, payload, slips, profiles } = fixture();
  const first = await service.saveSalarySlip(payload());
  const second = await service.saveSalarySlip(payload({ month: 2, customDeductions: [] }));
  const other = await service.saveSalarySlip(payload({ employeeId: "EMP2", values: { basic: "20000" } }));
  const savedProfiles = structuredClone(profiles);
  const deleted = await service.deleteSalarySlip({ employeeId: " EMP1 ", slipId: first.data.id });
  assert.equal(deleted.success, true);
  assert.deepEqual(slips.map(slip => String(slip._id)), [second.data.id, other.data.id]);
  assert.deepEqual(profiles, savedProfiles);
  const workspace = await service.getSalarySlipWorkspace({ employeeId: "EMP1", month: 1, year: 2027 });
  assert.equal(workspace.data.slip, null);
  assert.deepEqual(workspace.data.history.map(slip => slip.id), [second.data.id]);
  assert.equal(workspace.data.defaults.values.employeeAddress, "Sector 62, Noida");
  const recreated = await service.saveSalarySlip(payload({ customDeductions: [] }));
  assert.equal(recreated.success, true);
  assert.notEqual(recreated.data.id, first.data.id);
  assert.notEqual(recreated.data.slipNumber, first.data.slipNumber);
  assert.equal(slips.filter(slip => slip.periodKey === "EMP1:2027-01").length, 1);
});

test("deleting a slip rejects missing or malformed identifiers before connecting to the database", async () => {
  const { service, slips, connections, writes } = fixture([{ _id: "000000000000000000000001", employeeId: "EMP1" }]);
  const valid = { employeeId: "EMP1", slipId: "000000000000000000000001" };
  for (const input of [
    {}, { employeeId: valid.employeeId }, { slipId: valid.slipId },
    { ...valid, employeeId: " " }, { ...valid, employeeId: { $ne: "" } },
    { ...valid, employeeId: ["EMP1"] }, { ...valid, employeeId: 1 }, { ...valid, employeeId: "EMP\n1" },
    { ...valid, slipId: " " }, { ...valid, slipId: "not-an-id" }, { ...valid, slipId: "g".repeat(24) },
    { ...valid, slipId: { $ne: "" } }, { ...valid, slipId: [valid.slipId] }, { ...valid, slipId: 1 }
  ]) {
    const result = await service.deleteSalarySlip(input);
    assert.equal(result.success, false);
    assert.equal(typeof result.message, "string");
  }
  assert.equal(connections(), 0);
  assert.equal(writes(), 0);
  assert.equal(slips.length, 1);
});

test("missing slips and slips owned by another employee cannot be deleted or distinguished", async () => {
  const { service, payload, slips, profiles, writes } = fixture();
  const saved = await service.saveSalarySlip(payload());
  const previousWrites = writes();
  const savedProfiles = structuredClone(profiles);
  const wrongEmployee = await service.deleteSalarySlip({ employeeId: "EMP2", slipId: saved.data.id });
  const missing = await service.deleteSalarySlip({ employeeId: "EMP1", slipId: "ffffffffffffffffffffffff" });
  assert.deepEqual(wrongEmployee, missing);
  assert.equal(missing.success, false);
  assert.equal(slips.length, 1);
  assert.equal(slips[0]._id, saved.data.id);
  assert.deepEqual(profiles, savedProfiles);
  assert.equal(writes(), previousWrites);
  assert.equal((await service.deleteSalarySlip({ employeeId: "EMP1", slipId: saved.data.id })).success, true);
  assert.deepEqual(await service.deleteSalarySlip({ employeeId: "EMP1", slipId: saved.data.id }), missing);
});

test("legacy salary slips delete by employee code without overriding a recorded owner", async () => {
  const { service, slips } = fixture([
    { _id: "000000000000000000000009", values: { empCode: "EMP1" } },
    { _id: "000000000000000000000010", employeeId: "", values: { empCode: "EMP1" } },
    { _id: "000000000000000000000011", employeeId: "EMP2", values: { empCode: "EMP1" } }
  ]);
  for (const slipId of ["000000000000000000000009", "000000000000000000000010"]) {
    assert.equal((await service.deleteSalarySlip({ employeeId: "EMP2", slipId })).success, false);
    assert.equal((await service.deleteSalarySlip({ employeeId: "EMP1", slipId })).success, true);
  }
  assert.equal((await service.deleteSalarySlip({ employeeId: "EMP1", slipId: "000000000000000000000011" })).success, false);
  assert.equal(slips.length, 1);
  assert.equal(slips[0].employeeId, "EMP2");
});

test("the deleteSalarySlip action uses the salary management dashboard policy", async () => {
  const originalLoad = Module._load;
  const controllerPath = require.resolve("../src/server/controllers/attendance.controller");
  const calls = [];
  delete require.cache[controllerPath];
  Module._load = function(request, parent, isMain) {
    if (parent?.filename === controllerPath) {
      if (request === "../services/salary-slip.service") return { deleteSalarySlip: async payload => { calls.push(payload); return { success: true }; } };
      if (request.startsWith("../services/")) return {};
      if (request === "../models/Employee") return {};
      if (request === "../db/connection") return { connectDatabase: async () => { throw new Error("Dashboard role checks must not query employees."); } };
      if (request === "../security/dashboard-session") return {
        readDashboardSession: req => req.dashboardSession,
        readEmployeeSession: () => null,
        canAccessDashboardRole: (session, roles) => { assert.deepEqual(roles, ["hr"]); return Boolean(session) && (session.role === "admin" || roles.includes(session.role) || roles.includes(session.allowedRole)); }
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  let handleAttendanceAction;
  try { ({ handleAttendanceAction } = require(controllerPath)); } finally { Module._load = originalLoad; }
  try {
    const call = async dashboardSession => {
      const res = { code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
      await handleAttendanceAction({ body: { action: "deleteSalarySlip", employeeId: "EMP1", slipId: "000000000000000000000001" }, dashboardSession }, res);
      return res;
    };
    for (const session of [null, { role: "ceo" }, { role: "marketing" }, { role: "employee" }]) {
      const rejected = await call(session);
      assert.equal(rejected.code, 401);
      assert.equal(rejected.body.success, false);
    }
    assert.equal(calls.length, 0);
    const session = { role: "hr", name: "HR reviewer" };
    const accepted = await call(session);
    assert.equal(accepted.code, 200);
    assert.equal(accepted.body.success, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].employeeId, "EMP1");
    assert.equal(calls[0].slipId, "000000000000000000000001");
    assert.deepEqual(calls[0]._dashboardSession, session);
    assert.equal((await call({ role: "admin" })).body.success, true);
    assert.equal((await call({ role: "dashboard", allowedRole: "hr" })).body.success, true);
    assert.equal(calls.length, 3);
  } finally {
    delete require.cache[controllerPath];
  }
});

test("invalid amounts, empty deduction labels, invalid periods and missing employees are rejected", async () => {
  const { service, payload, slips } = fixture();
  for (const overrides of [
    { customDeductions: [{ label: "", amount: 2 }] }, { customDeductions: [{ label: "Bad", amount: -1 }] },
    { customDeductions: [{ label: "Bad", amount: "Infinity" }] }, { values: { basic: "1.001" } },
    { values: { basic: "Infinity" } }, { month: 13 }, { year: 2000.5 }, { employeeId: "missing" }
  ]) assert.equal((await service.saveSalarySlip(payload(overrides))).success, false);
  assert.equal(slips.length, 0);
});

test("server and screen totals agree at paise precision and exclude removed fields", async () => {
  const client = await import("../src/client/pages/hr/salary-slip-utils.mjs");
  const values = { basic: "0.10", hra: "0.20", epf: "100", loan: "0.03" };
  const removed = ["epf"], custom = [{ label: "Deduction", amount: 0.02 }];
  const totals = data.calculateTotals(values, removed, custom);
  assert.deepEqual(totals, { totalEarning: 0.3, totalDeduction: 0.05, netPay: 0.25 });
  assert.deepEqual(client.calculateTotals(values, removed, custom), totals);
  assert.equal(client.amountInWords(44699.75), "Rupees Forty Four Thousand Six Hundred Ninety Nine and Seventy Five Paise Only");
  assert.equal(client.amountInWords(-1), "Minus Rupees One Only");
});

test("legacy month formats and leap-year attendance normalize correctly", () => {
  for (const monthYear of ["September 2026", "Sep-2026", "2026-09", "09/2026", "2026 Sep"]) assert.equal(data.slipPeriod({ values: { monthYear } }).key, "2026-09");
  assert.equal(data.slipPeriod({ values: { monthYear: "unknown" } }), null);
  assert.equal(data.employeeDefaults({ employeeId: "E" }, null, data.period(2, 2028)).paidDays, "29");
});
