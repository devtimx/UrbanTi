import { cva, type VariantProps } from 'class-variance-authority';
import type { HTMLAttributes } from 'react';
import { cn } from '@/lib/cn';

const badgeVariants = cva(
  'inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap',
  {
    variants: {
      variant: {
        default: 'bg-primary-soft text-blue-800',
        neutral: 'bg-muted text-muted-foreground',
        success: 'bg-success-soft text-green-800',
        warning: 'bg-warning-soft text-amber-800',
        accent: 'bg-accent-soft text-orange-800',
        destructive: 'bg-destructive-soft text-red-800',
        outline: 'border border-border bg-card text-muted-foreground',
      },
    },
    defaultVariants: { variant: 'default' },
  },
);

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement>, VariantProps<typeof badgeVariants> {}

export function Badge({ className, variant, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ variant }), className)} {...props} />;
}
