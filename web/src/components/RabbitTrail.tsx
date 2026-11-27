import { ThumbsDown, ThumbsUp, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { currentItem, usePlayer } from '../store/player';
import { useRabbit, useRabbitTrail } from '../store/rabbit';

/**
 * Rabbit hole radio: the trail of artists as chips, why the walk went there, and thumbs. Nothing here decides anything:
 * the server owns the session and the queue; a thumb is a button press and the answer is the new trail.
 * `inline` sits inside the Now Playing sheet; the default strip floats above the player bar.
 */
export function RabbitTrail({ inline = false }: { inline?: boolean }) {
  const trail = useRabbitTrail();
  const zone = usePlayer((s) => s.zone);
  const curId = usePlayer((s) => currentItem(s.state)?.track.id);
  const busy = useRabbit((r) => r.busy);
  const [picked, setPicked] = useState<number | null>(null);
  const row = useRef<HTMLUListElement>(null);

  // The server plans hops ahead as songs go by: re-read the trail when the playing song changes.
  const active = !!trail;
  useEffect(() => { if (active) void useRabbit.getState().refresh(zone); }, [active, zone, curId]);
  // After a reload the session may still be there: ask once per zone.
  useEffect(() => { void useRabbit.getState().refresh(zone); }, [zone]);

  const cur = trail?.currentHop ?? null;
  useEffect(() => {
    setPicked(null);
    row.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
  }, [cur, trail?.hops.length]);

  if (!trail) return null;
  const shown = trail.hops[picked ?? cur ?? trail.hops.length - 1];
  return (
    <section className={`rabbit${inline ? ' rabbit--inline' : ''}`} aria-label="Rabbit hole trail">
      <div className="rabbit__row">
        <span className="rabbit__label">Rabbit hole</span>
        <ul className="rabbit__trail" ref={row}>
          {trail.hops.map((h, i) => (
            <li key={`${i}-${h.name}`} className="rabbit__li">
              {i > 0 && <span className="rabbit__arrow" aria-hidden>→</span>}
              <button
                className={`rabbit__chip${i === cur ? ' is-now' : ''}${h.status === 'skipped' ? ' is-skipped' : ''}${h.status === 'liked' ? ' is-liked' : ''}${h.newToYou ? ' is-new' : ''}`}
                aria-current={i === cur ? 'true' : undefined}
                title={h.reason}
                onClick={() => setPicked(picked === i ? null : i)}
              >
                {h.status === 'liked' && <ThumbsUp size={11} aria-label="liked" />}
                {h.name}
                {h.newToYou && <small>new</small>}
              </button>
            </li>
          ))}
        </ul>
        <div className="rabbit__btns">
          <button className="btn-icon" aria-label="Thumbs up: stay near this artist" title="Stay near this artist" disabled={busy || cur === null} onClick={() => void useRabbit.getState().thumb('up')}><ThumbsUp size={18} /></button>
          <button className="btn-icon" aria-label="Thumbs down: skip and steer away" title="Skip and steer away" disabled={busy || cur === null} onClick={() => void useRabbit.getState().thumb('down')}><ThumbsDown size={18} /></button>
          <button className="btn-icon" aria-label="End the rabbit hole" title="End the rabbit hole" onClick={() => void useRabbit.getState().stop()}><X size={18} /></button>
        </div>
      </div>
      <p className="rabbit__why">
        {shown ? <><b>{shown.name}</b> — {shown.reason}</> : null}
        {trail.notice && <span className="rabbit__note"> · {trail.notice}</span>}
      </p>
    </section>
  );
}
