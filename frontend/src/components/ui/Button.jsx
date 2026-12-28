import React from 'react'

/**
 * Reusable Button component adhering to the Academic Study Platform design system.
 *
 * @param {Object} props
 * @param {'primary' | 'secondary' | 'ghost' | 'danger'} [props.variant='primary']
 * @param {'sm' | 'md' | 'lg'} [props.size='md']
 * @param {boolean} [props.isLoading=false]
 * @param {boolean} [props.disabled=false]
 * @param {boolean} [props.fullWidth=false]
 * @param {React.ReactNode} [props.icon]
 * @param {'left' | 'right'} [props.iconPosition='left']
 * @param {React.ReactNode} props.children
 * @param {string} [props.className='']
 * @param {'button' | 'submit' | 'reset'} [props.type='button']
 */
export function Button({
  variant = 'primary',
  size = 'md',
  isLoading = false,
  disabled = false,
  fullWidth = false,
  icon = null,
  iconPosition = 'left',
  children,
  className = '',
  type = 'button',
  ...rest
}) {
  const baseClasses =
    'inline-flex items-center justify-center font-medium transition-all duration-150 select-none cursor-pointer focus:outline-none focus:ring-2 focus:ring-offset-2 active:scale-[0.98]'

  const variantClasses = {
    primary:
      'bg-indigo-700 hover:bg-indigo-800 text-white shadow-sm border border-transparent focus:ring-indigo-600 disabled:bg-indigo-400',
    secondary:
      'bg-white hover:bg-slate-50 text-slate-700 border border-slate-300 shadow-sm focus:ring-slate-400 disabled:bg-slate-100 disabled:text-slate-400 disabled:border-slate-200',
    ghost:
      'bg-transparent hover:bg-slate-100 text-slate-600 hover:text-slate-900 border border-transparent focus:ring-slate-300 disabled:text-slate-400',
    danger:
      'bg-red-600 hover:bg-red-700 text-white shadow-sm border border-transparent focus:ring-red-500 disabled:bg-red-400'
  }

  const sizeClasses = {
    sm: 'text-xs px-3 py-1.5 rounded-md min-h-[36px] gap-1.5',
    md: 'text-sm px-4 py-2.5 rounded-lg min-h-[44px] gap-2',
    lg: 'text-base px-5 py-3 rounded-lg min-h-[48px] gap-2.5'
  }

  const disabledClasses = (disabled || isLoading)
    ? 'opacity-60 cursor-not-allowed pointer-events-none active:scale-100'
    : ''

  const widthClass = fullWidth ? 'w-full' : ''

  return (
    <button
      type={type}
      disabled={disabled || isLoading}
      aria-busy={isLoading}
      className={`${baseClasses} ${variantClasses[variant] || variantClasses.primary} ${sizeClasses[size] || sizeClasses.md} ${disabledClasses} ${widthClass} ${className}`.trim()}
      {...rest}
    >
      {isLoading ? (
        <>
          <svg
            className="animate-spin -ml-0.5 mr-2 h-4 w-4 text-current"
            xmlns="http://www.w3.org/2000/svg"
            fill="none"
            viewBox="0 0 24 24"
            aria-hidden="true"
          >
            <circle
              className="opacity-25"
              cx="12"
              cy="12"
              r="10"
              stroke="currentColor"
              strokeWidth="4"
            />
            <path
              className="opacity-75"
              fill="currentColor"
              d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
            />
          </svg>
          <span>{children}</span>
        </>
      ) : (
        <>
          {icon && iconPosition === 'left' && (
            <span className="inline-flex shrink-0 items-center justify-center" aria-hidden="true">
              {icon}
            </span>
          )}
          <span>{children}</span>
          {icon && iconPosition === 'right' && (
            <span className="inline-flex shrink-0 items-center justify-center" aria-hidden="true">
              {icon}
            </span>
          )}
        </>
      )}
    </button>
  )
}

export default Button
