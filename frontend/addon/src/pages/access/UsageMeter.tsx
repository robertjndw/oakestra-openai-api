import { cn, Progress } from '@oakestra/ui';

import { formatCount } from '../../lib';

const WARN_AT = 80;

/** Tokens used against the effective limit; a bare number when the user is unlimited. */
export function UsageMeter({
  used,
  limit,
  username,
  span,
}: {
  used: number;
  limit: number | null;
  username: string;
  /** The quota window, "30 days": usage counts within it. */
  span: string;
}) {
  if (limit === null) {
    return (
      <span className="oakai:text-sm oakai:tabular-nums">
        {formatCount(used)}
        <span className="oakai:text-muted-foreground"> used in {span}</span>
      </span>
    );
  }
  // A limit of 0 is reached by any use at all, and also before it.
  const percent = limit === 0 ? 100 : (used / limit) * 100;
  const level = percent >= 100 ? 'over' : percent >= WARN_AT ? 'warn' : 'ok';
  // Floor, so 99.6% does not read as a reached 100%.
  const whole = Math.floor(percent);
  const shown = percent > 0 && whole === 0 ? '<1' : String(whole);
  return (
    <div className="oakai:flex oakai:flex-col oakai:gap-1.5" title={`Used in the last ${span}`}>
      <div className="oakai:flex oakai:items-baseline oakai:justify-between oakai:gap-2 oakai:text-sm oakai:tabular-nums">
        <span>
          {formatCount(used)}
          <span className="oakai:text-muted-foreground">/{formatCount(limit)}</span>
        </span>
        <span
          className={cn(
            'oakai:text-xs',
            level === 'over'
              ? 'oakai:font-medium oakai:text-destructive'
              : level === 'warn'
                ? 'oakai:font-medium oakai:text-warning'
                : 'oakai:text-muted-foreground',
          )}
        >
          {shown}%
        </span>
      </div>
      <Progress
        value={Math.min(100, percent)}
        aria-label={`${username} used ${shown}% of their limit`}
        className={cn(
          'oakai:h-1',
          level === 'over' && 'oakai:*:bg-destructive',
          level === 'warn' && 'oakai:*:bg-warning',
        )}
      />
    </div>
  );
}
