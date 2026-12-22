package store

import "context"

// Scanner is satisfied by *sql.Row and *sql.Rows, so one scan function can
// read a single row and a list.
type Scanner interface {
	Scan(dest ...any) error
}

// Collect runs query and scans every row. The slice is never nil: most
// callers render it as a JSON array.
func Collect[T any](ctx context.Context, q Querier, scan func(Scanner) (T, error), query string, args ...any) ([]T, error) {
	rows, err := q.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	out := []T{}
	for rows.Next() {
		v, err := scan(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

// CollectMap runs a query for two columns and maps the first to the second.
func CollectMap[K comparable, V any](ctx context.Context, q Querier, query string, args ...any) (map[K]V, error) {
	type pair struct {
		key   K
		value V
	}
	pairs, err := Collect(ctx, q, func(s Scanner) (p pair, err error) {
		err = s.Scan(&p.key, &p.value)
		return p, err
	}, query, args...)
	if err != nil {
		return nil, err
	}
	out := make(map[K]V, len(pairs))
	for _, p := range pairs {
		out[p.key] = p.value
	}
	return out, nil
}
