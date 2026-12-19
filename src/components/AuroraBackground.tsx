import React from 'react';
import { oklchCss, rgbToOklch, type Oklch, type Palette } from '../utils/palette';
interface AuroraBackgroundProps {
    palette: Palette | null;
    enabled?: boolean;
}
const hueDist = (a: number, b: number) => {
    const d = Math.abs(a - b) % 360;
    return d > 180 ? 360 - d : d;
};
export const AuroraBackground: React.FC<AuroraBackgroundProps> = ({ palette, enabled = true }) => {
    if (!enabled || !palette) {
        return <div aria-hidden className="absolute inset-0 z-0 bg-[#08080c]"/>;
    }
    const dominant = rgbToOklch(palette.primary);
    const others = [rgbToOklch(palette.secondary), rgbToOklch(palette.tertiary)];
    const accentSource = others.reduce((best, c) => (c.C > best.C ? c : best), others[0] ?? dominant);
    const accent: Oklch = hueDist(accentSource.H, dominant.H) < 22
        ? { ...accentSource, H: (dominant.H + 58) % 360, C: Math.max(accentSource.C, 0.085) }
        : accentSource;
    const wash = { ...dominant, L: 0.66, C: Math.min(dominant.C * 1.1, 0.2) };
    const accentLight = { ...accent, L: 0.72, C: Math.max(accent.C, 0.1) };
    const groundGlow = { ...dominant, L: 0.5, C: Math.min(dominant.C * 1.05, 0.19) };
    const base = { ...dominant, L: 0.12, C: dominant.C * 0.22 };
    return (<div aria-hidden className="pointer-events-none absolute inset-0 z-0 overflow-hidden bg-[#08080c]">
            <div className="aurora-surface absolute inset-0" style={{
            '--aurora-1': oklchCss(wash, 0.44),
            '--aurora-2': oklchCss(accentLight, 0.30),
            '--aurora-3': oklchCss(groundGlow, 0.35),
            '--aurora-4': oklchCss(accent, 0.18),
            '--aurora-base': oklchCss(base, 1),
        } as React.CSSProperties}/>

            
            <div className="absolute inset-0" style={{
            background: 'radial-gradient(125% 95% at 50% 118%, rgba(6,6,10,0.62) 0%, rgba(6,6,10,0.1) 58%, transparent 86%)',
        }}/>

            
            <div className="aurora-grain absolute -inset-[40%]"/>
        </div>);
};
