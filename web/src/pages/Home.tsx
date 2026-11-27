import { useQuery } from '@tanstack/react-query';
import { Play, Shuffle } from 'lucide-react';
import { api } from '../api';
import { browseApi } from '../browseApi';
import { AlbumCard, CardSkeleton } from '../components/AlbumCard';
import { HScroll, SectionHead } from '../components/Rows';
import { plural } from '../lib/format';
import { resolvePicks } from '../lib/radio';
import { usePlayer } from '../store/player';
import { useUi } from '../store/ui';
import { Link } from 'react-router-dom';

function greeting() {
  const h = new Date().getHours();
  return h < 5 ? 'Late night' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
}

export default function Home() {
  const added = useQuery({ queryKey: ['albums', 'home-added'], queryFn: () => api.albums({ sort: 'added', limit: 16 }) });
  const spotify = useQuery({ queryKey: ['albums', 'home-spotify'], queryFn: () => api.albums({ sort: 'added', source: 'spotify', limit: 16 }) });

  // Listening history comes from the server (mock mode serves fixture history through the same calls).
  const recent = useQuery({ queryKey: ['history', 'recent'], queryFn: () => browseApi.historyRecent(12), staleTime: 0, refetchOnMount: 'always' });
  const redis = useQuery({ queryKey: ['history', 'rediscover'], queryFn: () => browseApi.historyRediscover(8, 90), staleTime: 5 * 60_000 });
  // Dusty shelf: music you loved that has not been played lately, each with the reason it is here.
  const dusty = useQuery({ queryKey: ['history', 'dusty'], queryFn: () => browseApi.historyDusty(25, 12, 180), staleTime: 5 * 60_000 });
  const dustyAlbumIds = (dusty.data?.albums ?? []).map((a) => a.albumId);
  const dustyQs = useQuery({
    queryKey: ['album-summaries', 'dusty', dustyAlbumIds],
    queryFn: () => api.albumSummaries(dustyAlbumIds),
    enabled: dustyAlbumIds.length > 0,
    staleTime: 5 * 60_000,
  });
  const dustySongs = dusty.data?.songs ?? [];
  const dustyReason = new Map((dusty.data?.albums ?? []).map((a) => [a.albumId, a.reason]));
  // The server queues the mix on the current zone (the play call is the ordinary queue API).
  const playDustyMix = async () => {
    try {
      const items = await resolvePicks(dustySongs.map((s) => ({ trackId: s.trackId, reason: s.reason })));
      if (!items.length) { useUi.getState().toast('Could not load the dusty shelf songs'); return; }
      await usePlayer.getState().playItems(items, 0, { context: 'dusty' });
    } catch {
      useUi.getState().toast('Could not start the dusty shelf mix — is the server reachable?');
    }
  };
  // One request per row instead of a full album (tracks, credits, …) per card.
  const recentIds = (recent.data ?? []).map((r) => r.albumId);
  const redisIds = (redis.data ?? []).map((r) => r.albumId);
  const played = useQuery({
    queryKey: ['album-summaries', 'recent', recentIds],
    queryFn: () => api.albumSummaries(recentIds),
    enabled: recentIds.length > 0,
    staleTime: 60_000,
  });
  const rediscoverQs = useQuery({
    queryKey: ['album-summaries', 'rediscover', redisIds],
    queryFn: () => api.albumSummaries(redisIds),
    enabled: redisIds.length > 0,
    staleTime: 5 * 60_000,
  });
  const recentlyPlayed = played.data?.items ?? [];
  const rediscover = rediscoverQs.data?.items ?? [];

  const total = added.data?.total;

  return (
    <div className="page page--home">
      <header className="pagehead">
        <h1 className="pagehead__title">{greeting()}</h1>
        <p className="pagehead__sub">{total !== undefined ? `${plural(total, 'album')} in your library` : ' '}</p>
      </header>

      <section className="section">
        <SectionHead title="Recently added" to="/albums" />
        <HScroll>
          {added.data ? added.data.items.map((a, i) => <AlbumCard key={a.id} album={a} width={180} eager={i < 8} />) : Array.from({ length: 8 }, (_, i) => <CardSkeleton key={i} width={180} />)}
        </HScroll>
      </section>

      {recentlyPlayed.length > 0 && (
        <section className="section">
          <SectionHead title="Recently played" />
          <HScroll>{recentlyPlayed.map((a) => <AlbumCard key={a.id} album={a} width={180} />)}</HScroll>
        </section>
      )}

      {spotify.data && spotify.data.total > 0 && (
        <section className="section">
          <SectionHead title="From Spotify — your saved albums" to="/albums?source=spotify" />
          <HScroll>{spotify.data.items.map((a) => <AlbumCard key={a.id} album={a} width={180} />)}</HScroll>
        </section>
      )}

      {(() => {
        const dustyShelf = (dustyQs.data?.items ?? []).length > 0;
        const mixButton = dustySongs.length > 0 ? (
          <button className="btn btn--sm" onClick={() => void playDustyMix()}><Play size={13} fill="currentColor" /> Play dusty shelf mix</button>
        ) : null;
        if (dustyShelf) {
          return (
            <section className="section">
              <SectionHead title="Dusty shelf" action={mixButton} />
              <div className="grid grid--home">
                {(dustyQs.data?.items ?? []).map((a) => <AlbumCard key={a.id} album={a} note={dustyReason.get(a.id)} />)}
              </div>
            </section>
          );
        }
        // Too little history to say what was loved: keep the plain "Rediscover" row (and the mix, when songs exist).
        if (!(redis.isLoading || rediscoverQs.isLoading || rediscover.length > 0 || mixButton)) return null;
        return (
          <section className="section">
            <SectionHead title="Rediscover" action={<>{mixButton}<Link to="/albums?sort=title" className="sechead__link"><Shuffle size={13} /> Not played in 90 days</Link></>} />
            <div className="grid grid--home">
              {rediscover.length ? rediscover.map((a) => <AlbumCard key={a.id} album={a} />) : redis.isLoading || rediscoverQs.isLoading ? Array.from({ length: 8 }, (_, i) => <CardSkeleton key={i} />) : null}
            </div>
          </section>
        );
      })()}
    </div>
  );
}
