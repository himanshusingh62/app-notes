import React from 'react'

/**
 * Reusable Badge component for metadata, statuses, and qualitative tags.
 *
 * @param {Object} props
 * @param {'default' | 'primary' | 'success' | 'warning' | 'danger' | 'info'} [props.variant='default']
 * @param {'sm' | 'md'} [props.size='sm']
 * @param {boolean} [props.dot=false]
 * @param {React.ReactNode} [props.icon]
 * @param {React.ReactNode} props.children
 * @param {string} [props.className='']
 */
export function Badge({
  variant = 'default',
  size = 'sm',
  dot = false,
  icon = null,
  children,
  className = '',
  ...rest
}) {
  const baseClasses =
    'inline-flex items-center font-medium rounded-full border transition-colors select-none'

  const variantClasses = {
    default: 'bg-slate-100 text-slate-700 border-slate-200',
    primary: 'bg-indigo-50 text-indigo-700 border-indigo-200',
    success: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    warning: 'bg-amber-50 text-amber-700 border-amber-200',
    danger: 'bg-rose-50 text-rose-700 border-rose-200',
    info: 'bg-sky-50 text-sky-700 border-sky-200'
  }

  const dotClasses = {
    default: 'bg-slate-400',
    primary: 'bg-indigo-600',
    success: 'bg-emerald-500',
    warning: 'bg-amber-500',
    danger: 'bg-rose-500',
    info: 'bg-sky-500'
  }

  const sizeClasses = {
    sm: 'text-xs px-2.5 py-0.5 gap-1.5',
    md: 'text-sm px-3 py-1 gap-2'
  }

  return (
    <span
      className={`${baseClasses} ${variantClasses[variant] || variantClasses.default} ${sizeClasses[size] || sizeClasses.sm} ${className}`.trim()}
      {...rest}
    >
      {dot && (
        <span
          className={`h-1.5 w-1.5 rounded-full shrink-0 ${dotClasses[variant] || dotClasses.default}`}
          aria-hidden="true"
        />
      )}
      {icon && (
        <span className="inline-flex shrink-0 items-center justify-center" aria-hidden="true">
          {icon}
        </span>
      )}
      <span>{children}</span>
    </span>
  )
}

export default Badge
