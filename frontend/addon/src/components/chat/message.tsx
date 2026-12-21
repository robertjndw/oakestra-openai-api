import type * as React from 'react';
import { cn } from '@oakestra/ui';

function MessageGroup({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="message-group"
      className={cn('oakai:flex oakai:min-w-0 oakai:flex-col oakai:gap-2', className)}
      {...props}
    />
  );
}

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

function MessageAvatar({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="message-avatar"
      className={cn(
        'oakai:flex oakai:w-fit oakai:min-w-8 oakai:shrink-0 oakai:items-center oakai:justify-center oakai:self-end oakai:overflow-hidden oakai:rounded-full oakai:bg-muted oakai:group-has-data-[slot=message-footer]/message:-translate-y-8',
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

function MessageHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="message-header"
      className={cn(
        'oakai:flex oakai:max-w-full oakai:min-w-0 oakai:items-center oakai:px-3 oakai:text-xs oakai:font-medium oakai:text-muted-foreground oakai:group-has-data-[variant=ghost]/message:px-0',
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

export { MessageGroup, Message, MessageAvatar, MessageContent, MessageFooter, MessageHeader };
