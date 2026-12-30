import qrcode from 'qrcode-generator'
import { useMemo } from 'preact/hooks'

// Encode locally so pairing URLs never leave the browser for rendering.
export function QR({ value, size = 180, ...props }: { value: string; size?: number; x?: number; y?: number }) {
  const { side, path } = useMemo(() => {
    const code = qrcode(0, 'M')
    code.addData(value)
    code.make()
    const n = code.getModuleCount()
    let path = ''
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        if (code.isDark(y, x)) path += 'M' + (x + 4) + ' ' + (y + 4) + 'h1v1h-1z'
      }
    }
    return { side: n + 8, path }
  }, [value])
  return <svg {...props} width={size} height={size} viewBox={`0 0 ${side} ${side}`} role="img" aria-label="QR code for the short link">
    <rect width={side} height={side} fill="#fff" />
    <path d={path} fill="#102622" />
  </svg>
}
