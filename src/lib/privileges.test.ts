import { describe, expect, it } from "vitest";
import {
  databasePattern, grantStatements, groupPrivileges, hideHashes, mysqlLimitStatements, mysqlPrivileges,
  parseMysqlGrants, parsePgAttributes, parsePgGrants, pgAttributeStatements, pgPrivileges, roleStatements,
  type ScopeGrant,
} from "./privileges";

const known = mysqlPrivileges([
  "Alter", "Alter routine", "Create", "Delete", "Delete history", "Drop", "Execute", "Grant option", "Index",
  "Insert", "Process", "Proxy", "Select", "Super", "Update", "Usage",
]);
const ACC = "'deploy'@'%'";

const LINES = [
  "GRANT `reader` TO `deploy`@`%` WITH ADMIN OPTION",
  "GRANT PROCESS, DELETE HISTORY ON *.* TO `deploy`@`%` IDENTIFIED BY PASSWORD '*ABC' REQUIRE SSL WITH MAX_QUERIES_PER_HOUR 5",
  "GRANT ALL PRIVILEGES ON `my\\_db`.* TO `deploy`@`%`",
  "GRANT SELECT (a, `b c`), INSERT ON `gr`.`t.x` TO `deploy`@`%` WITH GRANT OPTION",
  "GRANT EXECUTE ON PROCEDURE `gr`.`p` TO `deploy`@`%`",
  "GRANT PROXY ON ''@'%' TO 'root'@'localhost' WITH GRANT OPTION",
];

describe("reading SHOW GRANTS", () => {
  const g = parseMysqlGrants(LINES, known);

  it("understands scopes, roles and grant options", () => {
    expect(g.roles).toEqual([{ ref: "`reader`", label: "reader", admin: true }]);
    expect(g.scopes.map((s) => s.scope)).toEqual([
      { kind: "global", db: "", name: "" },
      { kind: "database", db: "my\\_db", name: "" },
      { kind: "table", db: "gr", name: "t.x" },
      { kind: "procedure", db: "gr", name: "p" },
    ]);
    expect(g.scopes.map((s) => s.grantOption)).toEqual([false, false, true, false]);
    expect(g.scopes[0].privs).toEqual(["PROCESS", "DELETE HISTORY"]);
    expect(g.scopes[1].privs).toEqual(known("database"));
    expect(g.scopes[2].privs).toEqual(["SELECT (a, `b c`)", "INSERT"]);
  });

  it("keeps what it cannot edit, without password hashes", () => {
    expect(g.other).toHaveLength(1);
    expect(hideHashes(LINES[1])).toContain("PASSWORD '***' REQUIRE SSL");
    expect(hideHashes("x IDENTIFIED WITH 'plug' AS 'hash' REQUIRE")).not.toContain("hash");
  });

  it("writes nothing when nothing changed", () => {
    expect(grantStatements("mariadb", ACC, g.scopes, g.scopes, known)).toEqual([]);
  });

  it("recreates the same grants for a copy of the account", () => {
    const s = grantStatements("mariadb", "'copy'@'%'", [], g.scopes, known);
    expect(s).toContain("GRANT ALL PRIVILEGES ON `my\\_db`.* TO 'copy'@'%'");
    expect(s).toContain("GRANT SELECT (`a`, `b c`), INSERT ON `gr`.`t.x` TO 'copy'@'%' WITH GRANT OPTION");
  });
});

describe("GRANT / REVOKE", () => {
  const db = (privs: string[], grantOption = false): ScopeGrant => ({
    scope: { kind: "database", db: databasePattern("a_b"), name: "" },
    privs,
    grantOption,
  });

  it("only touches what changed", () => {
    expect(grantStatements("mysql", ACC, [db(["SELECT", "INSERT"])], [db(["SELECT", "UPDATE"])], known)).toEqual([
      "REVOKE INSERT ON `a\\_b`.* FROM 'deploy'@'%'",
      "GRANT UPDATE ON `a\\_b`.* TO 'deploy'@'%'",
    ]);
  });

  it("handles the grant option and full removal", () => {
    expect(grantStatements("mysql", ACC, [db(["SELECT"])], [db(["SELECT"], true)], known)).toEqual([
      "GRANT USAGE ON `a\\_b`.* TO 'deploy'@'%' WITH GRANT OPTION",
    ]);
    expect(grantStatements("mysql", ACC, [db(known("database"), true)], [], known)).toEqual([
      "REVOKE ALL PRIVILEGES ON `a\\_b`.* FROM 'deploy'@'%'",
      "REVOKE GRANT OPTION ON `a\\_b`.* FROM 'deploy'@'%'",
    ]);
  });

  it("writes PostgreSQL objects and per-privilege grant options", () => {
    const pgKnown = pgPrivileges(160000);
    const g = parsePgGrants(
      [
        ["table", "public", "orders", "SELECT", "true"],
        ["table", "public", "orders", "INSERT", "true"],
        ["function", "public", "add(integer, integer)", "EXECUTE", "false"],
        ["column", "public", "orders.id", "SELECT", "false"],
      ],
      [["reader", "false"]],
    );
    expect(g.other).toEqual(["SELECT on column public.orders.id"]);
    expect(g.roles[0]).toEqual({ ref: '"reader"', label: "reader", admin: false });
    const after = [{ ...g.scopes[0], privs: ["SELECT", "UPDATE"], grantOption: false }];
    expect(grantStatements("postgres", '"app"', g.scopes, after, pgKnown)).toEqual([
      'REVOKE INSERT ON TABLE "public"."orders" FROM "app"',
      'REVOKE GRANT OPTION FOR SELECT ON TABLE "public"."orders" FROM "app"',
      'REVOKE EXECUTE ON FUNCTION "public"."add"(integer, integer) FROM "app"',
      'GRANT UPDATE ON TABLE "public"."orders" TO "app"',
    ]);
  });

  it("makes a new role take effect on MySQL 8", () => {
    const r = { ref: "`r`@`%`", label: "r", admin: false };
    expect(roleStatements("mysql", ACC, [], [r])).toEqual([
      "GRANT `r`@`%` TO 'deploy'@'%'",
      "SET DEFAULT ROLE ALL TO 'deploy'@'%'",
    ]);
    expect(roleStatements("mariadb", ACC, [{ ...r, admin: true }], [r])).toEqual([
      "REVOKE ADMIN OPTION FOR `r`@`%` FROM 'deploy'@'%'",
    ]);
  });
});

describe("limits and attributes", () => {
  it("alters only what changed", () => {
    const b = { ssl: "", queries: 0, updates: 0, connections: 0, userConnections: 0, defaultRole: "" };
    expect(mysqlLimitStatements(ACC, b, b)).toEqual([]);
    expect(mysqlLimitStatements(ACC, b, { ...b, ssl: "ANY", queries: 9, defaultRole: "r" })).toEqual([
      "ALTER USER 'deploy'@'%' REQUIRE SSL WITH MAX_QUERIES_PER_HOUR 9",
      "SET DEFAULT ROLE 'r' FOR 'deploy'@'%'",
    ]);
  });

  it("does the same for PostgreSQL roles", () => {
    const b = parsePgAttributes(["true", "false", "false", "false", "false", "false", "-1", null])!;
    expect(b.flags.login).toBe(true);
    const a = { ...b, flags: { ...b.flags, login: false, createdb: true }, connectionLimit: 5, validUntil: "2030-01-01" };
    expect(pgAttributeStatements("app", b, a)).toEqual([
      `ALTER ROLE "app" NOLOGIN CREATEDB CONNECTION LIMIT 5 VALID UNTIL '2030-01-01'`,
    ]);
  });

  it("groups every privilege exactly once", () => {
    const all = [...known("global"), "SELECT (a)"];
    expect(groupPrivileges(all).flatMap((g) => g.privs).sort()).toEqual([...all].sort());
  });
});
