import React from 'react'

const SIZE_CLASSES = {
  sm: 'h-8 w-8 rounded-lg',
  md: 'h-9 w-9 rounded-lg',
  lg: 'h-12 w-12 rounded-xl'
}

const SVG_SIZE_CLASSES = {
  sm: 'w-6 h-6',
  md: 'w-7 h-7',
  lg: 'w-9 h-9'
}

/**
 * Official App Notes brand mark using the geometric AN monogram.
 */
export function AppLogo({
  size = 'md',
  showWordmark = true,
  wordmarkText = 'App Notes',
  className = '',
  badgeClassName = '',
  wordmarkClassName = 'text-slate-900 font-semibold tracking-tight'
}) {
  const boxCls = SIZE_CLASSES[size] || SIZE_CLASSES.md
  const svgCls = SVG_SIZE_CLASSES[size] || SVG_SIZE_CLASSES.md

  return (
    <span className={`inline-flex items-center gap-2.5 ${className}`}>
      <span
        className={`${boxCls} bg-white border border-slate-200/90 text-slate-950 inline-flex items-center justify-center shadow-xs shrink-0 ${badgeClassName}`}
        aria-hidden="true"
      >
        <svg
          xmlns="http://www.w3.org/2000/svg"
          viewBox="0 0 100 100"
          fill="currentColor"
          className={svgCls}
        >
          <path d="M11 72.78 L32.76 27.22 L47.74 27.22 L61.49 58.42 L76.27 27.22 L89 27.22 L67.24 72.78 L52.26 72.78 L38.51 41.58 L23.73 72.78 Z" />
          <path d="M38.71 49.79 L44.87 64.57 L27.63 72.78 Z" />
          <path d="M61.29 50.21 L55.13 35.43 L72.37 27.22 Z" />
        </svg>
      </span>
      {showWordmark && (
        <span className={`truncate ${wordmarkClassName}`}>{wordmarkText}</span>
      )}
    </span>
  )
}

export default AppLogo
