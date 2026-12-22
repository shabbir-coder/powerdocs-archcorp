// Builds a parameterized `IN (@p0, @p1, ...)` clause and binds each value
// on the given request, so caller-controlled id lists never get interpolated
// into the query string.
function bindInClause(request, paramPrefix, values) {
  const names = values.map((v, i) => {
    const name = `${paramPrefix}${i}`;
    request.input(name, v);
    return `@${name}`;
  });
  return names.join(', ');
}

// Above this many ids, a document's related rows (files, thread, ...) are read
// for the whole table and filtered here instead: compiling an IN list of
// thousands of parameters costs SQL Server far more than scanning these small
// tables (an unpaged register went from ~10 s to ~2 s).
const BULK_IDS = 300;

/** `{ sql, keep }`: the WHERE condition on `column` for `ids`, and — in bulk
 *  mode — the id Set the caller must filter the rows by. */
function docIdFilter(request, column, ids, paramPrefix = 'doc') {
  if (ids.length > BULK_IDS) return { sql: '1 = 1', keep: new Set(ids) };
  return { sql: `${column} IN (${bindInClause(request, paramPrefix, ids)})`, keep: null };
}

module.exports = { bindInClause, docIdFilter, BULK_IDS };
