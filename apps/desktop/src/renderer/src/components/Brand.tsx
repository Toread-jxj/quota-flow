import { useId } from 'react'

interface BrandMarkProps {
  size?: number
  className?: string
}

/** FramePilot 镜枢品牌标：取景框、调度轨道与中心枢纽节点。 */
export function BrandMark({ size = 18, className }: BrandMarkProps) {
  const id = useId().replace(/:/g, '')
  const bgId = `fp-bg-${id}`
  const orbitId = `fp-orbit-${id}`
  const coreId = `fp-core-${id}`

  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 512 512"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={bgId} x1="58" y1="42" x2="454" y2="470" gradientUnits="userSpaceOnUse">
          <stop stopColor="#18244a" />
          <stop offset="0.55" stopColor="#101827" />
          <stop offset="1" stopColor="#080c17" />
        </linearGradient>
        <linearGradient id={orbitId} x1="126" y1="378" x2="396" y2="124" gradientUnits="userSpaceOnUse">
          <stop stopColor="#22d3ee" />
          <stop offset="0.5" stopColor="#6c63ff" />
          <stop offset="1" stopColor="#a78bfa" />
        </linearGradient>
        <radialGradient id={coreId} cx="0" cy="0" r="1" gradientTransform="translate(222 212) rotate(48) scale(105)">
          <stop stopColor="#f8fafc" />
          <stop offset="0.35" stopColor="#a7f3d0" />
          <stop offset="1" stopColor="#22d3ee" />
        </radialGradient>
      </defs>

      <rect x="28" y="28" width="456" height="456" rx="116" fill={`url(#${bgId})`} />
      <rect x="29.5" y="29.5" width="453" height="453" rx="114.5" fill="none" stroke="#ffffff1f" strokeWidth="3" />

      <path d="M118 188V130C118 123 123 118 130 118H188" fill="none" stroke="#f8fafc" strokeWidth="24" strokeLinecap="round" />
      <path d="M324 118H382C389 118 394 123 394 130V188" fill="none" stroke="#f8fafc" strokeWidth="24" strokeLinecap="round" />
      <path d="M394 324V382C394 389 389 394 382 394H324" fill="none" stroke="#f8fafc" strokeWidth="24" strokeLinecap="round" />
      <path d="M188 394H130C123 394 118 389 118 382V324" fill="none" stroke="#f8fafc" strokeWidth="24" strokeLinecap="round" />

      <ellipse cx="256" cy="256" rx="145" ry="94" transform="rotate(-24 256 256)" fill="none" stroke={`url(#${orbitId})`} strokeWidth="18" strokeLinecap="round" />
      <ellipse cx="256" cy="256" rx="145" ry="94" transform="rotate(66 256 256)" fill="none" stroke={`url(#${orbitId})`} strokeWidth="10" strokeLinecap="round" opacity="0.58" />

      <circle cx="150" cy="323" r="21" fill="#22d3ee" stroke="#dffaff" strokeWidth="8" />
      <circle cx="361" cy="188" r="19" fill="#8b7cff" stroke="#eeeaff" strokeWidth="8" />
      <circle cx="329" cy="362" r="16" fill="#a7f3d0" stroke="#effff8" strokeWidth="7" />

      <circle cx="256" cy="256" r="78" fill="#111a32" stroke={`url(#${orbitId})`} strokeWidth="12" />
      <circle cx="256" cy="256" r="47" fill={`url(#${coreId})`} />
      <circle cx="256" cy="256" r="17" fill="#ffffff" />
    </svg>
  )
}
