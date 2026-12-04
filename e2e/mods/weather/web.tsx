/**
 * Calls of a tool named "Weather" (e2e/mods/kit-echo asks for one) drawn as a
 * small forecast card instead of the app's row. A mod with web code only.
 * For a place it cannot draw ("Atlantis") it throws: the app's row is shown.
 */
import type { ToolView, WandrWeb } from '@wandr/mod-api';

interface Forecast {
  temp: number;
  high: number;
  low: number;
  sky: string;
}

const card = {
  display: 'flex',
  alignItems: 'center',
  gap: '14px',
  maxWidth: '340px',
  padding: '14px 16px',
  borderRadius: 'var(--r-card)',
  background: 'linear-gradient(155deg, #2f6fdf, #5b9cf0)',
  color: '#fff',
  boxShadow: '0 1px 2px rgba(0, 0, 0, 0.12)',
};

function isForecast(x: unknown): x is Forecast {
  return typeof x === 'object' && x !== null && 'temp' in x && 'sky' in x;
}

function parse(output: string | undefined): Forecast | undefined {
  if (output === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(output);
    return isForecast(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The city the call asked about. */
const cityOf = (input: unknown): string =>
  typeof input === 'object' && input !== null && 'city' in input && typeof input.city === 'string'
    ? input.city
    : 'Somewhere';

export function activate(wandr: WandrWeb): void {
  const { Icon, Spinner } = wandr.ui;

  // oxlint-disable-next-line unicorn/consistent-function-scoping -- its JSX draws wandr.ui's components
  function WeatherCard({ input, output, status }: ToolView) {
    const city = cityOf(input);
    if (city === 'Atlantis') throw new Error('There is no sky to draw in Atlantis');
    const f = parse(output);
    if (status === 'error' || (status === 'done' && f === undefined))
      return (
        <div style={{ ...card, background: 'var(--cell)', color: 'var(--label)' }}>
          <Icon name="warn" size={20} />
          <span style={{ font: '500 15px/1.3 var(--font)' }}>No forecast for {city}</span>
        </div>
      );
    return (
      <div style={card} data-forecast={city}>
        <div style={{ flex: '1', minWidth: '0' }}>
          <div style={{ font: '600 15px/1.2 var(--font)', letterSpacing: '-0.01em' }}>{city}</div>
          <div
            style={{ font: '300 40px/1.05 var(--font-display)', letterSpacing: '-0.03em', marginTop: '2px' }}
          >
            {f === undefined ? '–' : `${f.temp}°`}
          </div>
        </div>
        <div style={{ textAlign: 'right', font: '500 13px/1.4 var(--font)' }}>
          {f === undefined ? (
            <Spinner size={18} />
          ) : (
            <>
              <div style={{ font: '600 15px/1.3 var(--font)' }}>{f.sky}</div>
              <div style={{ opacity: '0.85' }}>
                H:{f.high}° L:{f.low}°
              </div>
            </>
          )}
        </div>
      </div>
    );
  }

  wandr.renderTool('Weather', WeatherCard);
}
