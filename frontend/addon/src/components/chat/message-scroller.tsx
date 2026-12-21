import type * as React from 'react';
import { Button, cn } from '@oakestra/ui';
import {
  MessageScroller as MessageScrollerPrimitive,
  useMessageScroller,
  useMessageScrollerScrollable,
  useMessageScrollerVisibility,
} from '@shadcn/react/message-scroller';
import { ArrowDownIcon } from 'lucide-react';

function MessageScrollerProvider(
  props: React.ComponentProps<typeof MessageScrollerPrimitive.Provider>,
) {
  return <MessageScrollerPrimitive.Provider {...props} />;
}

function MessageScroller({
  className,
  ...props
}: React.ComponentProps<typeof MessageScrollerPrimitive.Root>) {
  return (
    <MessageScrollerPrimitive.Root
      data-slot="message-scroller"
      className={cn(
        'oakai:group/message-scroller oakai:relative oakai:flex oakai:size-full oakai:min-h-0 oakai:flex-col oakai:overflow-hidden',
        className,
      )}
      {...props}
    />
  );
}

function MessageScrollerViewport({
  className,
  ...props
}: React.ComponentProps<typeof MessageScrollerPrimitive.Viewport>) {
  return (
    <MessageScrollerPrimitive.Viewport
      data-slot="message-scroller-viewport"
      className={cn(
        'oakai:size-full oakai:min-h-0 oakai:min-w-0 oakai:scroll-fade-b oakai:scrollbar-thin oakai:scrollbar-gutter-stable oakai:overflow-y-auto oakai:overscroll-contain oakai:contain-content oakai:data-autoscrolling:scrollbar-none oakai:data-pending-scroll:invisible',
        className,
      )}
      {...props}
    />
  );
}

function MessageScrollerContent({
  className,
  ...props
}: React.ComponentProps<typeof MessageScrollerPrimitive.Content>) {
  return (
    <MessageScrollerPrimitive.Content
      data-slot="message-scroller-content"
      className={cn('oakai:flex oakai:h-max oakai:min-h-full oakai:flex-col oakai:gap-8', className)}
      {...props}
    />
  );
}

function MessageScrollerItem({
  className,
  scrollAnchor = false,
  ...props
}: React.ComponentProps<typeof MessageScrollerPrimitive.Item>) {
  return (
    <MessageScrollerPrimitive.Item
      data-slot="message-scroller-item"
      scrollAnchor={scrollAnchor}
      className={cn(
        'oakai:min-w-0 oakai:shrink-0 oakai:[contain-intrinsic-size:auto_10rem] oakai:[content-visibility:auto]',
        className,
      )}
      {...props}
    />
  );
}

function MessageScrollerButton({
  direction = 'end',
  className,
  children,
  render,
  variant = 'secondary',
  size = 'icon-sm',
  ...props
}: React.ComponentProps<typeof MessageScrollerPrimitive.Button> &
  Pick<React.ComponentProps<typeof Button>, 'variant' | 'size'>) {
  return (
    <MessageScrollerPrimitive.Button
      data-slot="message-scroller-button"
      data-direction={direction}
      data-variant={variant}
      data-size={size}
      direction={direction}
      className={cn(
        'oakai:absolute oakai:inset-s-1/2 oakai:-translate-x-1/2 oakai:border-border oakai:bg-background oakai:text-foreground oakai:transition-[translate,scale,opacity] oakai:duration-200 oakai:hover:bg-muted oakai:hover:text-foreground oakai:data-[active=false]:pointer-events-none oakai:data-[active=false]:scale-95 oakai:data-[active=false]:opacity-0 oakai:data-[active=false]:duration-400 oakai:data-[active=false]:ease-[cubic-bezier(0.7,0,0.84,0)] oakai:data-[active=true]:translate-y-0 oakai:data-[active=true]:scale-100 oakai:data-[active=true]:opacity-100 oakai:data-[active=true]:ease-[cubic-bezier(0.23,1,0.32,1)] oakai:data-[direction=end]:bottom-4 oakai:data-[direction=end]:data-[active=false]:translate-y-full oakai:data-[direction=start]:top-4 oakai:data-[direction=start]:data-[active=false]:-translate-y-full oakai:rtl:translate-x-1/2 oakai:data-[direction=start]:[&_svg]:rotate-180',
        className,
      )}
      render={render ?? <Button variant={variant} size={size} />}
      {...props}
    >
      {children ?? (
        <>
          <ArrowDownIcon />
          <span className="oakai:sr-only">
            {direction === 'end' ? 'Scroll to end' : 'Scroll to start'}
          </span>
        </>
      )}
    </MessageScrollerPrimitive.Button>
  );
}

export {
  MessageScrollerProvider,
  MessageScroller,
  MessageScrollerViewport,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerButton,
  useMessageScroller,
  useMessageScrollerScrollable,
  useMessageScrollerVisibility,
};
