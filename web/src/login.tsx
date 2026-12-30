import { KeyRound } from 'lucide-preact'
import { QR } from './qr'

export function Brand() {
  return <img src="/logo-full.svg" class="brand" width="160" height="36" alt="Schnips" />
}

// The folded strip is continuous. Each face turns behind the next at its short edge.
function LabelRoll() {
  return <div class="roll" aria-hidden="true">
    <svg viewBox="0 0 720 760" width="720" height="760">
      <defs>
        <linearGradient id="reverse">
          <stop stop-color="#062820" />
          <stop offset=".35" stop-color="#106552" />
          <stop offset=".65" stop-color="#106552" />
          <stop offset="1" stop-color="#062820" />
        </linearGradient>
        <linearGradient id="paper">
          <stop stop-color="#b5c5b9" />
          <stop offset=".10" stop-color="#fff" />
          <stop offset=".92" stop-color="#fff" />
          <stop offset="1" stop-color="#c5cfc4" />
        </linearGradient>
        <pattern id="holes" width="28" height="18" patternUnits="userSpaceOnUse">
          <circle cx="14" cy="9" r="4.3" fill="#122f27" />
        </pattern>
      </defs>
      <g transform="rotate(-16 360 380)">
        <g id="tail">
          <path fill="url(#reverse)" d="M92 271Q92 315 174 344L546 468Q614 484 614 521V708Q614 683 546 662L174 538Q92 510 92 489Z" />
          <path fill="#cbfbde" d="M-400 548H564Q614 548 614 521V708Q614 741 546 741H-400Z" />
          <path fill="url(#holes)" d="M-200 576H540V594H-200ZM-200 702H540V720H-200Z"/>
          <path d="M252 548v193" stroke="#528870" stroke-width="2.8" stroke-dasharray="9 8" />
          <path fill="none" stroke="#0f4438" stroke-width="17" d="M322 647H536M486 598L536 647L486 696" />
        </g>
        <use href="#tail" transform="rotate(180 360 380)" />
        <rect x="92" y="271" width="536" height="218" fill="url(#paper)" />
        <path d="M92 271H628M92 489H628" stroke="#fff" stroke-width="1" />
        <path d="M418 271v218" stroke="#8c9d97" stroke-width="2.8" stroke-dasharray="9 8" />
        <path fill="url(#holes)" d="M135 288H400V306H135ZM135 450H400V468H135Z" />
        <text x="142" y="422" font-size="117" letter-spacing="-4" font-weight="680" fill="#102622">8c.lc</text>
        <QR value="https://8c.lc/" size={158} x={432} y={301} />
      </g>
    </svg>
  </div>
}

export function Login({ expired }: { expired: boolean }) {
  return <main class="login">
    <div class="intro">
      <Brand />
      <div>
        <h1>Short links &amp;<br />pairing codes</h1>
        <p>Manage links on 8c.lc, choose where they lead and see how people use them.</p>
        {expired && <p role="status">Your session ended. Sign in again to continue.</p>}
        <a class="button primary" href="/auth/login"><KeyRound />Sign in with QuickMe</a>
      </div>
      <span class="byline">8c.lc</span>
    </div>
    <LabelRoll />
  </main>
}
