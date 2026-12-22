import type * as React from 'react';
import { cn } from '@oakestra/ui';

function Message({
  className,
  align = 'start',
  ...props
}: React.ComponentProps<'div'> & { align?: 'start' | 'end' }) {
  return (
    <div
      data-slot="message"
      data-align={align}
      className={cn(
        'oakai:group/message oakai:relative oakai:flex oakai:w-full oakai:min-w-0 oakai:gap-2 oakai:text-sm oakai:data-[align=end]:flex-row-reverse',
        className,
      )}
      {...props}
    />
  );
}

function MessageContent({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="message-content"
      className={cn(
        'oakai:flex oakai:w-full oakai:min-w-0 oakai:flex-col oakai:gap-2.5 oakai:wrap-break-word oakai:group-data-[align=end]/message:*:data-slot:self-end',
        className,
      )}
      {...props}
    />
  );
}

function MessageFooter({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="message-footer"
      className={cn(
        'oakai:flex oakai:max-w-full oakai:min-w-0 oakai:items-center oakai:px-3 oakai:text-xs oakai:font-medium oakai:text-muted-foreground oakai:group-has-data-[variant=ghost]/message:px-0 oakai:group-data-[align=end]/message:justify-end',
        className,
      )}
      {...props}
    />
  );
}

export { Message, MessageContent, MessageFooter };
