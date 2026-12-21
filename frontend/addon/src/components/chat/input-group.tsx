import type * as React from 'react';
import { Button, Input, Textarea, cn } from '@oakestra/ui';
import { cva, type VariantProps } from 'class-variance-authority';

function InputGroup({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="input-group"
      role="group"
      className={cn(
        'oakai:group/input-group oakai:relative oakai:flex oakai:w-full oakai:items-center oakai:rounded-md oakai:border oakai:border-input oakai:shadow-xs oakai:transition-[color,box-shadow] oakai:outline-none oakai:dark:bg-input/30',
        'oakai:h-9 oakai:min-w-0 oakai:has-[>textarea]:h-auto',
        'oakai:has-[>[data-align=inline-start]]:[&>input]:pl-2',
        'oakai:has-[>[data-align=inline-end]]:[&>input]:pr-2',
        'oakai:has-[>[data-align=block-start]]:h-auto oakai:has-[>[data-align=block-start]]:flex-col oakai:has-[>[data-align=block-start]]:[&>input]:pb-3',
        'oakai:has-[>[data-align=block-end]]:h-auto oakai:has-[>[data-align=block-end]]:flex-col oakai:has-[>[data-align=block-end]]:[&>input]:pt-3',
        'oakai:has-[[data-slot=input-group-control]:focus-visible]:border-ring oakai:has-[[data-slot=input-group-control]:focus-visible]:ring-2 oakai:has-[[data-slot=input-group-control]:focus-visible]:ring-ring/30',
        'oakai:has-[[data-slot][aria-invalid=true]]:border-destructive oakai:has-[[data-slot][aria-invalid=true]]:ring-destructive/20 oakai:dark:has-[[data-slot][aria-invalid=true]]:ring-destructive/40',
        className,
      )}
      {...props}
    />
  );
}

const inputGroupAddonVariants = cva(
  'oakai:flex oakai:h-auto oakai:cursor-text oakai:items-center oakai:justify-center oakai:gap-2 oakai:py-1.5 oakai:text-sm oakai:font-medium oakai:text-muted-foreground oakai:select-none oakai:group-data-[disabled=true]/input-group:opacity-50 oakai:[&>kbd]:rounded-[calc(var(--radius)-5px)] oakai:[&>svg:not([class*=size-])]:size-4',
  {
    variants: {
      align: {
        'inline-start':
          'oakai:order-first oakai:pl-3 oakai:has-[>button]:ml-[-0.45rem] oakai:has-[>kbd]:ml-[-0.35rem]',
        'inline-end':
          'oakai:order-last oakai:pr-3 oakai:has-[>button]:mr-[-0.45rem] oakai:has-[>kbd]:mr-[-0.35rem]',
        'block-start':
          'oakai:order-first oakai:w-full oakai:justify-start oakai:px-3 oakai:pt-3 oakai:group-has-[>input]/input-group:pt-2.5 oakai:[.border-b]:pb-3',
        'block-end':
          'oakai:order-last oakai:w-full oakai:justify-start oakai:px-3 oakai:pb-3 oakai:group-has-[>input]/input-group:pb-2.5 oakai:[.border-t]:pt-3',
      },
    },
    defaultVariants: {
      align: 'inline-start',
    },
  },
);

function InputGroupAddon({
  className,
  align = 'inline-start',
  ...props
}: React.ComponentProps<'div'> & VariantProps<typeof inputGroupAddonVariants>) {
  return (
    // A pointer convenience from the shadcn source: clicking beside the controls focuses the
    // input, which keyboard users reach with Tab anyway.
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-noninteractive-element-interactions
    <div
      role="group"
      data-slot="input-group-addon"
      data-align={align}
      className={cn(inputGroupAddonVariants({ align }), className)}
      onClick={(e) => {
        if ((e.target as HTMLElement).closest('button')) {
          return;
        }
        e.currentTarget.parentElement?.querySelector('input')?.focus();
      }}
      {...props}
    />
  );
}

const inputGroupButtonVariants = cva(
  'oakai:flex oakai:items-center oakai:gap-2 oakai:text-sm oakai:shadow-none',
  {
    variants: {
      size: {
        xs: 'oakai:h-6 oakai:gap-1 oakai:rounded-[calc(var(--radius)-5px)] oakai:px-2 oakai:has-[>svg]:px-2 oakai:[&>svg:not([class*=size-])]:size-3.5',
        sm: 'oakai:h-8 oakai:gap-1.5 oakai:rounded-md oakai:px-2.5 oakai:has-[>svg]:px-2.5',
        'icon-xs': 'oakai:size-6 oakai:rounded-[calc(var(--radius)-5px)] oakai:p-0 oakai:has-[>svg]:p-0',
        'icon-sm': 'oakai:size-8 oakai:p-0 oakai:has-[>svg]:p-0',
      },
    },
    defaultVariants: {
      size: 'xs',
    },
  },
);

function InputGroupButton({
  className,
  type = 'button',
  variant = 'ghost',
  size = 'xs',
  ...props
}: Omit<React.ComponentProps<typeof Button>, 'size'> &
  VariantProps<typeof inputGroupButtonVariants>) {
  return (
    <Button
      type={type}
      data-size={size}
      variant={variant}
      className={cn(inputGroupButtonVariants({ size }), className)}
      {...props}
    />
  );
}

function InputGroupText({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    <span
      className={cn(
        'oakai:flex oakai:items-center oakai:gap-2 oakai:text-sm oakai:text-muted-foreground oakai:[&_svg]:pointer-events-none oakai:[&_svg:not([class*=size-])]:size-4',
        className,
      )}
      {...props}
    />
  );
}

function InputGroupInput({ className, ...props }: React.ComponentProps<'input'>) {
  return (
    <Input
      data-slot="input-group-control"
      className={cn(
        'oakai:flex-1 oakai:rounded-none oakai:border-0 oakai:bg-transparent oakai:shadow-none oakai:focus-visible:ring-0 oakai:dark:bg-transparent',
        className,
      )}
      {...props}
    />
  );
}

function InputGroupTextarea({ className, ...props }: React.ComponentProps<'textarea'>) {
  return (
    <Textarea
      data-slot="input-group-control"
      className={cn(
        'oakai:flex-1 oakai:resize-none oakai:rounded-none oakai:border-0 oakai:bg-transparent oakai:py-3 oakai:shadow-none oakai:focus-visible:ring-0 oakai:dark:bg-transparent',
        className,
      )}
      {...props}
    />
  );
}

export {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupText,
  InputGroupInput,
  InputGroupTextarea,
};
