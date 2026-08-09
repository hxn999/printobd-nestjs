/**
 * A small in-memory stand-in for `PrismaService`, used by the Tier 1
 * access-control suite (docs/hardening-plan.md).
 *
 * Why this exists: the per-service specs already assert that the right `where`
 * clause is *handed to* Prisma. That proves the clause is constructed; it does
 * not prove the clause excludes the other tenant's row. This evaluates the
 * clause against real fixture rows, so `GET /api/print-order/7` as user B
 * genuinely has to fail to find user A's order rather than merely be observed
 * asking politely.
 *
 * It is deliberately *not* a general Prisma emulator. It supports exactly the
 * operators and relation traversals the services under test use, and **throws
 * on anything it does not recognise** — an unsupported filter key must fail the
 * test loudly rather than silently match everything, which would turn a green
 * IDOR test into a lie.
 */

import { PRISMA_OMIT } from '../prisma/prisma.service';

type Row = Record<string, any>;

/**
 * `parent[localField] === child[foreignField]` is the whole join model. `list`
 * says whether the relation is to-many (filters use `some`/`every`/`none`) or
 * to-one (the filter is a nested where, optionally wrapped in `is`/`isNot`).
 */
type Relation = {
  model: string;
  list: boolean;
  localField: string;
  foreignField: string;
};

const RELATIONS: Record<string, Record<string, Relation>> = {
  user: {
    roles: {
      model: 'userRole',
      list: true,
      localField: 'id',
      foreignField: 'userId',
    },
    connectedPrinter: {
      model: 'printer',
      list: false,
      localField: 'id',
      foreignField: 'connectedUserId',
    },
    printOrders: {
      model: 'printOrder',
      list: true,
      localField: 'id',
      foreignField: 'userId',
    },
    fileProcesses: {
      model: 'fileProcess',
      list: true,
      localField: 'id',
      foreignField: 'userId',
    },
  },
  userRole: {
    user: {
      model: 'user',
      list: false,
      localField: 'userId',
      foreignField: 'id',
    },
    role: {
      model: 'role',
      list: false,
      localField: 'roleId',
      foreignField: 'name',
    },
  },
  role: {
    users: {
      model: 'userRole',
      list: true,
      localField: 'name',
      foreignField: 'roleId',
    },
    permissions: {
      model: 'rolePermission',
      list: true,
      localField: 'name',
      foreignField: 'roleId',
    },
  },
  rolePermission: {
    role: {
      model: 'role',
      list: false,
      localField: 'roleId',
      foreignField: 'name',
    },
    permission: {
      model: 'permission',
      list: false,
      localField: 'permissionId',
      foreignField: 'id',
    },
  },
  printer: {
    connectedUser: {
      model: 'user',
      list: false,
      localField: 'connectedUserId',
      foreignField: 'id',
    },
    printOrders: {
      model: 'printOrder',
      list: true,
      localField: 'id',
      foreignField: 'printerId',
    },
    serialCounters: {
      model: 'printOrderSerialCounter',
      list: true,
      localField: 'id',
      foreignField: 'printerId',
    },
  },
  printOrderSerialCounter: {
    printer: {
      model: 'printer',
      list: false,
      localField: 'printerId',
      foreignField: 'id',
    },
  },
  printOrder: {
    user: {
      model: 'user',
      list: false,
      localField: 'userId',
      foreignField: 'id',
    },
    printer: {
      model: 'printer',
      list: false,
      localField: 'printerId',
      foreignField: 'id',
    },
    prints: {
      model: 'print',
      list: true,
      localField: 'id',
      foreignField: 'printOrderId',
    },
    payments: {
      model: 'paymentTransaction',
      list: true,
      localField: 'id',
      foreignField: 'printOrderId',
    },
    // The machine's own view of the job, now that findOne and findPrinterOrders
    // return it (docs/lifecycle-hardening.md #7).
    progress: {
      model: 'printOrderProgress',
      list: false,
      localField: 'id',
      foreignField: 'printOrderId',
    },
  },
  printOrderProgress: {
    printOrder: {
      model: 'printOrder',
      list: false,
      localField: 'printOrderId',
      foreignField: 'id',
    },
  },
  print: {
    printOrder: {
      model: 'printOrder',
      list: false,
      localField: 'printOrderId',
      foreignField: 'id',
    },
    fileProcess: {
      model: 'fileProcess',
      list: false,
      localField: 'fileProcessId',
      foreignField: 'id',
    },
  },
  fileProcess: {
    user: {
      model: 'user',
      list: false,
      localField: 'userId',
      foreignField: 'id',
    },
    print: {
      model: 'print',
      list: false,
      localField: 'id',
      foreignField: 'fileProcessId',
    },
  },
  paymentTransaction: {
    printOrder: {
      model: 'printOrder',
      list: false,
      localField: 'printOrderId',
      foreignField: 'id',
    },
    user: {
      model: 'user',
      list: false,
      localField: 'userId',
      foreignField: 'id',
    },
  },
  permission: {},
  varsity: {},
  printingPoint: {},
  refreshToken: {
    user: {
      model: 'user',
      list: false,
      localField: 'userId',
      foreignField: 'id',
    },
  },
  passwordResetToken: {
    user: {
      model: 'user',
      list: false,
      localField: 'userId',
      foreignField: 'id',
    },
  },
};

const SCALAR_OPERATORS = new Set([
  'equals',
  'not',
  'in',
  'notIn',
  'gt',
  'gte',
  'lt',
  'lte',
  'contains',
  'startsWith',
  'endsWith',
  'mode',
]);

function isPlainObject(v: unknown): v is Row {
  return (
    typeof v === 'object' &&
    v !== null &&
    !Array.isArray(v) &&
    !(v instanceof Date)
  );
}

function comparable(v: unknown): unknown {
  return v instanceof Date ? v.getTime() : v;
}

function equals(a: unknown, b: unknown): boolean {
  if (a === null || a === undefined) return b === null || b === undefined;
  return comparable(a) === comparable(b);
}

function matchScalar(value: unknown, condition: unknown): boolean {
  if (condition === null || !isPlainObject(condition)) {
    return equals(value, condition);
  }

  const insensitive = condition.mode === 'insensitive';
  const fold = (v: unknown) =>
    insensitive && typeof v === 'string' ? v.toLowerCase() : v;

  for (const [op, operand] of Object.entries(condition)) {
    if (!SCALAR_OPERATORS.has(op)) {
      throw new Error(`in-memory prisma: unsupported filter operator "${op}"`);
    }
    switch (op) {
      case 'mode':
        break;
      case 'equals':
        if (!equals(value, operand)) return false;
        break;
      case 'not':
        if (matchScalar(value, operand)) return false;
        break;
      case 'in':
        if (!(operand as unknown[]).some((o) => equals(value, o))) return false;
        break;
      case 'notIn':
        if ((operand as unknown[]).some((o) => equals(value, o))) return false;
        break;
      case 'gt':
        if (!((comparable(value) as any) > (comparable(operand) as any)))
          return false;
        break;
      case 'gte':
        if (!((comparable(value) as any) >= (comparable(operand) as any)))
          return false;
        break;
      case 'lt':
        if (!((comparable(value) as any) < (comparable(operand) as any)))
          return false;
        break;
      case 'lte':
        if (!((comparable(value) as any) <= (comparable(operand) as any)))
          return false;
        break;
      case 'contains':
        if (typeof value !== 'string') return false;
        if (!String(fold(value)).includes(String(fold(operand)))) return false;
        break;
      case 'startsWith':
        if (typeof value !== 'string') return false;
        if (!String(fold(value)).startsWith(String(fold(operand))))
          return false;
        break;
      case 'endsWith':
        if (typeof value !== 'string') return false;
        if (!String(fold(value)).endsWith(String(fold(operand)))) return false;
        break;
    }
  }
  return true;
}

export class InMemoryPrisma {
  private readonly tables = new Map<string, Row[]>();
  private readonly sequences = new Map<string, number>();

  /** Every model delegate the services touch, created lazily below. */
  [model: string]: any;

  constructor() {
    for (const model of Object.keys(RELATIONS)) {
      this.tables.set(model, []);
      this.sequences.set(model, 0);
      Object.defineProperty(this, model, {
        value: this.delegate(model),
        enumerable: true,
      });
    }
  }

  /** Seed fixture rows. Ids are taken as-given so tests can reference them. */
  seed(model: string, rows: Row[]): void {
    const table = this.table(model);
    for (const row of rows) {
      table.push({ ...row });
      if (typeof row.id === 'number') {
        this.sequences.set(
          model,
          Math.max(this.sequences.get(model) ?? 0, row.id),
        );
      }
    }
  }

  table(model: string): Row[] {
    const table = this.tables.get(model);
    if (!table) throw new Error(`in-memory prisma: unknown model "${model}"`);
    return table;
  }

  reset(): void {
    for (const model of this.tables.keys()) {
      this.tables.set(model, []);
      this.sequences.set(model, 0);
    }
  }

  $transaction = async (arg: any) => {
    if (typeof arg === 'function') return arg(this);
    return Promise.all(arg);
  };

  $connect = async () => undefined;
  $disconnect = async () => undefined;

  // ---------------------------------------------------------------- matching

  private matchWhere(model: string, row: Row, where: unknown): boolean {
    if (!where || !isPlainObject(where)) return true;

    for (const [key, condition] of Object.entries(where)) {
      if (condition === undefined) continue;

      if (key === 'AND') {
        const clauses = Array.isArray(condition) ? condition : [condition];
        if (!clauses.every((c) => this.matchWhere(model, row, c))) return false;
        continue;
      }
      if (key === 'OR') {
        if (
          !(condition as unknown[]).some((c) => this.matchWhere(model, row, c))
        )
          return false;
        continue;
      }
      if (key === 'NOT') {
        const clauses = Array.isArray(condition) ? condition : [condition];
        if (clauses.some((c) => this.matchWhere(model, row, c))) return false;
        continue;
      }

      const relation = RELATIONS[model]?.[key];
      if (relation) {
        if (!this.matchRelation(row, relation, condition)) return false;
        continue;
      }

      if (!(key in row) && !isPlainObject(condition)) {
        // A filter on a column the fixture never defines is almost always a
        // typo in the test rather than an intentional "is null" check.
        throw new Error(
          `in-memory prisma: ${model}.${key} is not a column on the seeded row`,
        );
      }

      if (!matchScalar(row[key], condition)) return false;
    }

    return true;
  }

  private matchRelation(row: Row, relation: Relation, condition: any): boolean {
    const related = this.table(relation.model).filter((r) =>
      equals(r[relation.foreignField], row[relation.localField]),
    );

    if (relation.list) {
      const keys = Object.keys(condition);
      for (const key of keys) {
        const inner = condition[key];
        const matches = related.filter((r) =>
          this.matchWhere(relation.model, r, inner),
        );
        if (key === 'some' && matches.length === 0) return false;
        else if (key === 'none' && matches.length > 0) return false;
        else if (key === 'every' && matches.length !== related.length)
          return false;
        else if (!['some', 'none', 'every'].includes(key)) {
          throw new Error(
            `in-memory prisma: unsupported list relation filter "${key}"`,
          );
        }
      }
      return true;
    }

    // to-one: `{ is: null }`, `{ is: {...} }`, `{ isNot: {...} }`, or a bare
    // nested where.
    if (condition === null) return related.length === 0;
    if (
      isPlainObject(condition) &&
      ('is' in condition || 'isNot' in condition)
    ) {
      if ('is' in condition) {
        if (condition.is === null) return related.length === 0;
        if (
          !related.some((r) => this.matchWhere(relation.model, r, condition.is))
        )
          return false;
      }
      if ('isNot' in condition) {
        if (condition.isNot === null) return related.length > 0;
        if (
          related.some((r) =>
            this.matchWhere(relation.model, r, condition.isNot),
          )
        )
          return false;
      }
      return true;
    }
    return related.some((r) => this.matchWhere(relation.model, r, condition));
  }

  // -------------------------------------------------------------- projection

  private omitFor(model: string, queryOmit: Row | undefined): Set<string> {
    const omitted = new Set<string>();
    const globalOmit = (PRISMA_OMIT as Record<string, Row>)[model];
    for (const [field, on] of Object.entries(globalOmit ?? {})) {
      if (on) omitted.add(field);
    }
    for (const [field, on] of Object.entries(queryOmit ?? {})) {
      if (on) omitted.add(field);
      else omitted.delete(field);
    }
    return omitted;
  }

  private project(model: string, row: Row, args: Row = {}): Row {
    const omitted = this.omitFor(model, args.omit);
    const out: Row = {};

    if (args.select) {
      for (const [key, spec] of Object.entries(args.select)) {
        if (!spec) continue;
        const relation = RELATIONS[model]?.[key];
        if (relation) {
          out[key] = this.resolveRelation(row, relation, spec);
        } else {
          out[key] = row[key];
        }
      }
      return out;
    }

    for (const [key, value] of Object.entries(row)) {
      if (!omitted.has(key)) out[key] = value;
    }

    for (const [key, spec] of Object.entries(args.include ?? {})) {
      if (!spec) continue;
      const relation = RELATIONS[model]?.[key];
      if (!relation) {
        throw new Error(`in-memory prisma: ${model} has no relation "${key}"`);
      }
      out[key] = this.resolveRelation(row, relation, spec);
    }

    return out;
  }

  private resolveRelation(row: Row, relation: Relation, spec: any): any {
    const nested = isPlainObject(spec) ? spec : {};
    const related = this.table(relation.model)
      .filter((r) => equals(r[relation.foreignField], row[relation.localField]))
      .filter((r) => this.matchWhere(relation.model, r, nested.where))
      .map((r) => this.project(relation.model, r, nested));

    return relation.list ? related : (related[0] ?? null);
  }

  // ------------------------------------------------------------------- query

  private query(model: string, args: Row = {}): Row[] {
    let rows = this.table(model).filter((r) =>
      this.matchWhere(model, r, args.where),
    );

    if (args.orderBy) {
      const clause = Array.isArray(args.orderBy)
        ? args.orderBy[0]
        : args.orderBy;
      const [field, direction] = Object.entries(clause)[0] as [string, string];
      rows = [...rows].sort((a, b) => {
        const av = comparable(a[field]) as any;
        const bv = comparable(b[field]) as any;
        const cmp = av === bv ? 0 : av > bv ? 1 : -1;
        return direction === 'desc' ? -cmp : cmp;
      });
    }

    const skip = args.skip ?? 0;
    return args.take === undefined
      ? rows.slice(skip)
      : rows.slice(skip, skip + args.take);
  }

  private delegate(model: string) {
    const self = this;
    return {
      findMany: async (args: Row = {}) =>
        self.query(model, args).map((r) => self.project(model, r, args)),

      findFirst: async (args: Row = {}) => {
        const [row] = self.query(model, args);
        return row ? self.project(model, row, args) : null;
      },

      findUnique: async (args: Row = {}) => {
        const [row] = self.query(model, args);
        return row ? self.project(model, row, args) : null;
      },

      findUniqueOrThrow: async (args: Row = {}) => {
        const [row] = self.query(model, args);
        if (!row) throw new Error('in-memory prisma: no record found');
        return self.project(model, row, args);
      },

      count: async (args: Row = {}) =>
        self.table(model).filter((r) => self.matchWhere(model, r, args.where))
          .length,

      create: async (args: Row) => {
        const next = (self.sequences.get(model) ?? 0) + 1;
        self.sequences.set(model, next);
        const row: Row = { id: next, createdAt: new Date(), ...args.data };
        self.table(model).push(row);
        return self.project(model, row, args);
      },

      createMany: async (args: Row) => {
        const data = Array.isArray(args.data) ? args.data : [args.data];
        for (const item of data) {
          const next = (self.sequences.get(model) ?? 0) + 1;
          self.sequences.set(model, next);
          self.table(model).push({ id: next, createdAt: new Date(), ...item });
        }
        return { count: data.length };
      },

      update: async (args: Row) => {
        const [row] = self.query(model, { where: args.where });
        if (!row) throw new Error(`in-memory prisma: no ${model} to update`);
        Object.assign(row, args.data);
        return self.project(model, row, args);
      },

      updateMany: async (args: Row) => {
        const rows = self.query(model, { where: args.where });
        rows.forEach((r) => Object.assign(r, args.data));
        return { count: rows.length };
      },

      delete: async (args: Row) => {
        const table = self.table(model);
        const index = table.findIndex((r) =>
          self.matchWhere(model, r, args.where),
        );
        if (index === -1)
          throw new Error(`in-memory prisma: no ${model} to delete`);
        const [row] = table.splice(index, 1);
        return self.project(model, row, args);
      },

      deleteMany: async (args: Row = {}) => {
        const table = self.table(model);
        const keep = table.filter(
          (r) => !self.matchWhere(model, r, args.where),
        );
        const removed = table.length - keep.length;
        self.tables.set(model, keep);
        return { count: removed };
      },
    };
  }
}
