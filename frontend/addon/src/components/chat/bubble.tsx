import type * as React from 'react';
import { cn } from '@oakestra/ui';
import { cva, type VariantProps } from 'class-variance-authority';

function BubbleGroup({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="bubble-group"
      className={cn('oakai:flex oakai:min-w-0 oakai:flex-col oakai:gap-2', className)}
      {...props}
    />
  );
}

const bubbleVariants = cva(
  'oakai:group/bubble oakai:relative oakai:flex oakai:w-fit oakai:max-w-[80%] oakai:min-w-0 oakai:flex-col oakai:gap-1 oakai:group-data-[align=end]/message:self-end oakai:data-[align=end]:self-end oakai:data-[variant=ghost]:max-w-full',
  {
    variants: {
      variant: {
        // The person's own messages: a neutral surface, because primary is kept for controls.
        muted: 'oakai:*:data-[slot=bubble-content]:bg-muted oakai:*:data-[slot=bubble-content]:text-foreground',
        ghost:
          'oakai:border-none oakai:*:data-[slot=bubble-content]:rounded-none oakai:*:data-[slot=bubble-content]:bg-transparent oakai:*:data-[slot=bubble-content]:p-0',
        destructive:
          'oakai:*:data-[slot=bubble-content]:bg-destructive/10 oakai:*:data-[slot=bubble-content]:text-destructive oakai:dark:*:data-[slot=bubble-content]:bg-destructive/20',
      },
    },
    defaultVariants: {
      variant: 'muted',
    },
  },
);

function Bubble({
  variant = 'muted',
  align = 'start',
  className,
  ...props
}: React.ComponentProps<'div'> &
  VariantProps<typeof bubbleVariants> & {
    align?: 'start' | 'end';
  }) {
  return (
    <div
      data-slot="bubble"
      data-variant={variant}
      data-align={align}
      className={cn(bubbleVariants({ variant }), className)}
      {...props}
    />
  );
}

function BubbleContent({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="bubble-content"
      className={cn(
        'oakai:w-fit oakai:max-w-full oakai:min-w-0 oakai:overflow-hidden oakai:rounded-lg oakai:border oakai:border-transparent oakai:px-3 oakai:py-2 oakai:text-sm oakai:leading-relaxed oakai:wrap-break-word oakai:group-data-[align=end]/bubble:self-end oakai:[button]:text-left oakai:[button,a]:transition-colors oakai:[button,a]:outline-none oakai:[button,a]:focus-visible:border-ring oakai:[button,a]:focus-visible:ring-2 oakai:[button,a]:focus-visible:ring-ring/50',
        className,
      )}
      {...props}
    />
  );
}

const bubbleReactionsVariants = cva(
  'oakai:absolute oakai:z-10 oakai:flex oakai:w-fit oakai:shrink-0 oakai:items-center oakai:justify-center oakai:gap-1 oakai:rounded-full oakai:bg-muted oakai:px-1.5 oakai:py-0.5 oakai:text-sm oakai:ring-3 oakai:ring-card oakai:has-[button]:p-0',
  {
    variants: {
      side: {
        top: 'oakai:top-0 oakai:-translate-y-3/4',
        bottom: 'oakai:bottom-0 oakai:translate-y-3/4',
      },
      align: {
        start: 'oakai:left-3',
        end: 'oakai:right-3',
      },
    },
    defaultVariants: {
      side: 'bottom',
      align: 'end',
    },
  },
);

function BubbleReactions({
  side = 'bottom',
  align = 'end',
  className,
  ...props
}: React.ComponentProps<'div'> & {
  align?: 'start' | 'end';
  side?: 'top' | 'bottom';
}) {
  return (
    <div
      data-slot="bubble-reactions"
      data-align={align}
      data-side={side}
      className={cn(bubbleReactionsVariants({ side, align }), className)}
      {...props}
    />
  );
}

export { BubbleGroup, Bubble, BubbleContent, BubbleReactions };
