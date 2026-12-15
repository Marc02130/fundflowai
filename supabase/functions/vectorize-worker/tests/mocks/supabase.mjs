export const updates = [];
export const inserts = [];
export const rows = {};

export function resetSupabase() {
  updates.length = 0;
  inserts.length = 0;
  for (const key of Object.keys(rows)) delete rows[key];
}

export function createClient() {
  return {
    from(table) {
      const api = {
        update(values) {
          updates.push({ table, values: { ...values } });
          return api;
        },
        insert(values) {
          inserts.push({ table, values: { ...values } });
          return api;
        },
        select() {
          return api;
        },
        eq() {
          return api;
        },
        lt() {
          return api;
        },
        order() {
          return api;
        },
        limit() {
          return api;
        },
        single() {
          const row = rows[table] ?? null;
          return Promise.resolve({ data: row, error: row ? null : { message: 'missing' } });
        },
        then(onFulfilled, onRejected) {
          return Promise.resolve({ data: rows[table] ?? null, error: null }).then(onFulfilled, onRejected);
        },
      };
      return api;
    },
    rpc() {
      return Promise.resolve({ data: null, error: null });
    },
  };
}
