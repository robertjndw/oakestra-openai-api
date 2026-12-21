import type * as React from 'react';
import { ChevronRightIcon } from 'lucide-react';
import { Collapsible, CollapsibleContent, CollapsibleTrigger, cn } from '@oakestra/ui';

function Trace({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="trace"
      className={cn(
        'oakai:flex oakai:w-full oakai:min-w-0 oakai:flex-col oakai:gap-2 oakai:*:has-[>[data-slot=trace-line]]:flex oakai:*:has-[>[data-slot=trace-line]]:w-fit oakai:*:has-[>[data-slot=trace-line]]:max-w-full oakai:*:has-[>[data-slot=trace-line]]:min-w-0 oakai:*:has-[>[data-slot=trace-line]]:rounded-md oakai:*:has-[>[data-slot=trace-line]]:text-left oakai:*:has-[>[data-slot=trace-line]]:outline-none oakai:*:has-[>[data-slot=trace-line]]:focus-visible:ring-2 oakai:*:has-[>[data-slot=trace-line]]:focus-visible:ring-ring/50',
        className,
      )}
      {...props}
    />
  );
}

function TraceLine({
  className,
  status,
  ...props
}: React.ComponentProps<'span'> & {
  status?: 'running' | 'error' | 'pending';
}) {
  return (
    <span
      data-slot="trace-line"
      data-status={status}
      className={cn(
        'oakai:flex oakai:w-fit oakai:max-w-full oakai:min-w-0 oakai:items-center oakai:gap-2 oakai:text-sm oakai:text-muted-foreground oakai:transition-colors oakai:in-[a,button]:cursor-pointer oakai:in-[a:hover,button:hover]:text-foreground oakai:data-[status=error]:text-destructive oakai:data-[status=error]:in-[a:hover,button:hover]:text-destructive oakai:data-[status=pending]:opacity-60 oakai:data-[status=running]:*:data-[slot=trace-title]:motion-safe:animate-pulse',
        className,
      )}
      {...props}
    />
  );
}

function TraceIcon({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    <span
      data-slot="trace-icon"
      aria-hidden="true"
      className={cn(
        "oakai:flex oakai:size-4 oakai:shrink-0 oakai:items-center oakai:justify-center oakai:[&_svg]:pointer-events-none oakai:[&_svg:not([class*='size-'])]:size-4 oakai:[[data-slot=trace-title]~&]:-ml-1",
        className,
      )}
      {...props}
    />
  );
}

function TraceTitle({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    <span data-slot="trace-title" className={cn('oakai:min-w-0 oakai:truncate', className)} {...props} />
  );
}

function TraceDescription({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    <span
      data-slot="trace-description"
      className={cn('oakai:shrink-0 oakai:text-muted-foreground oakai:tabular-nums', className)}
      {...props}
    />
  );
}

function TraceCollapsible({
  className,
  ...props
}: Omit<React.ComponentProps<typeof Collapsible>, 'asChild' | 'open'> &
  (
    | { open?: undefined }
    | {
        open: boolean;
        onOpenChange: NonNullable<React.ComponentProps<typeof Collapsible>['onOpenChange']>;
      }
  )) {
  return (
    <Collapsible
      data-slot="trace-collapsible"
      className={cn('oakai:flex oakai:w-full oakai:min-w-0 oakai:flex-col', className)}
      {...props}
    />
  );
}

function TraceCollapsibleTrigger({
  className,
  children,
  ...props
}: Omit<React.ComponentProps<typeof CollapsibleTrigger>, 'asChild'>) {
  return (
    <CollapsibleTrigger
      data-slot="trace-collapsible-trigger"
      className={cn(
        'oakai:group/trace-collapsible-trigger oakai:flex oakai:w-fit oakai:max-w-full oakai:min-w-0 oakai:cursor-pointer oakai:items-center oakai:gap-1 oakai:rounded-md oakai:text-left oakai:text-muted-foreground oakai:transition-colors oakai:outline-none oakai:hover:text-foreground oakai:focus-visible:ring-2 oakai:focus-visible:ring-ring/50 oakai:has-[[data-status=error]]:text-destructive',
        className,
      )}
      {...props}
    >
      {children}
      <TraceIcon className="oakai:transition-transform oakai:group-aria-expanded/trace-collapsible-trigger:rotate-90">
        <ChevronRightIcon />
      </TraceIcon>
    </CollapsibleTrigger>
  );
}

function TraceCollapsibleContent({
  className,
  children,
  ...props
}: Omit<React.ComponentProps<typeof CollapsibleContent>, 'asChild'>) {
  return (
    <CollapsibleContent
      data-slot="trace-collapsible-content"
      className="oakai:min-w-0 oakai:overflow-hidden"
      {...props}
    >
      <div
        data-slot="trace-collapsible-content-inner"
        className={cn(
          'oakai:mt-2 oakai:mb-1 oakai:ml-[calc(--spacing(2)-1px)] oakai:min-w-0 oakai:border-l oakai:pr-1 oakai:pl-4 oakai:leading-relaxed oakai:wrap-break-word oakai:text-muted-foreground',
          className,
        )}
      >
        {children}
      </div>
    </CollapsibleContent>
  );
}

export {
  Trace,
  TraceLine,
  TraceIcon,
  TraceTitle,
  TraceDescription,
  TraceCollapsible,
  TraceCollapsibleTrigger,
  TraceCollapsibleContent,
};
