import { Image } from 'expo-image';
import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useEffect, useMemo, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { Logo } from '@/components/logo';
import { TabBar } from '@/components/tab-bar';
import { NewsTab } from '@/components/team-tabs/news-tab';
import { PlayersTab } from '@/components/team-tabs/players-tab';
import { ScheduleTab } from '@/components/team-tabs/schedule-tab';
import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { Spacing } from '@/constants/theme';
import { useAsync } from '@/hooks/use-async';
import { useTeams } from '@/hooks/use-teams';
import { useTheme } from '@/hooks/use-theme';
import { Article } from '@/lib/feeds';
import { DEFAULT_LEAGUE, getLeague } from '@/lib/league-catalog';
import { LeaderEntry, leaderBoards } from '@/lib/leader-boards';
import { lastCompletedSeason } from '@/lib/leagues';
import {
  ClaimFilter,
  ClaimType,
  filterByClaimType,
  withClaimTypes,
} from '@/lib/claim-type';
import { Player, fetchTeamRoster } from '@/lib/roster';
import { fetchGameOdds, fetchTeamSchedule, TeamSchedule } from '@/lib/schedule';
import { clusterArticles, leadsWithDuplicates } from '@/lib/cluster';
import { balanceBySource } from '@/lib/source-balance';
import { withTeamMentions } from '@/lib/team-mentions';
import { inkOn, visibleOn } from '@/lib/color';
import { fetchTeamColor } from '@/lib/team-color';
import { StatLeader, fetchTeamStatLeaders } from '@/lib/team-leaders';
import { withinFeedWindow } from '@/lib/article-retention';
import { fetchTeamNewsPoolWithStore } from '@/lib/article-store';
import type { TeamNewsPool } from '@/lib/team-news-pool';

type TabKey = 'news' | 'schedule' | 'players';

const TABS: { key: TabKey; label: string }[] = [
  { key: 'news', label: 'News' },
  { key: 'schedule', label: 'Schedule' },
  { key: 'players', label: 'Players' },
];

/** The roster and its stat leaders load together, so they're one async unit. */
interface RosterData {
  players: Player[];
  leaders: StatLeader[];
  /** Which season `leaders` is from, read when they land — see `recent` below. */
  season: number;
}

export default function TeamScreen() {
  const theme = useTheme();
  const params = useLocalSearchParams<{
    id: string;
    name: string;
    shortName: string;
    logoUrl: string;
    /** Which league this team came from — see the note on `league` below. */
    leagueId?: string;
    /** The color the Teams grid already resolved, when arriving from it. */
    accent?: string;
  }>();

  // Every fetch on this screen keys off an ESPN team id, and those are only
  // unique within a sport — team 13 is a different team in each one. So the
  // league has to come from the caller rather than from a default: with one,
  // an NFL team id quietly builds football/college-football URLs and caches
  // under a college-football key, which is a wrong screen that looks like a
  // working one.
  //
  // Falls back for the case the params can't cover — a deep link, or a
  // process restart on this route — matching what team-badge-row.tsx and
  // multi-team-feed.ts do with the same question.
  const league = useMemo(() => getLeague(params.leagueId ?? '') ?? DEFAULT_LEAGUE, [params.leagueId]);

  const [tab, setTab] = useState<TabKey>('news');
  // This team's own league, named rather than left to the default. The
  // whole league is what's wanted — the pool carries stories about this
  // team's opponents and neighbours, and those should be tagged as such —
  // but scoping it by *this* league rather than by what the user follows is
  // what keeps a deep link into an unfollowed league from arriving with no
  // team list at all, which would leave every story on the screen untagged.
  // It is also one standings request instead of one per followed league.
  const { teams, loading: teamsLoading } = useTeams(league);
  const [claimFilter, setClaimFilter] = useState<ClaimFilter>('all');

  // A deep link carries an id and nothing else — no name, no logo — so those
  // are resolved from the league's team list instead. Everything else on this
  // screen keys off the id alone and works either way; the name is the one
  // thing that has no fallback, and `teams` is already in hand for tagging.
  const team = useMemo(() => teams.find((t) => t.id === params.id), [teams, params.id]);
  const name = params.name || team?.name || '';
  const shortName = params.shortName || team?.shortName || '';
  const logoUrl = params.logoUrl || team?.logoUrl || '';

  // The name the pool matches articles against, and the gate on fetching at
  // all. Empty is not a degraded input here, it's a destructive one:
  // `wordBoundaryMatch(text, '')` is true, so a nameless pool keeps every
  // national story it sees and then caches that under this team's own key for
  // the TTL — the next legitimate visit reads back a feed of other people's
  // news. So the loads below wait for a name rather than fetching without one.
  const poolName = shortName || name;

  // Nothing left to wait for and still no name: an id that isn't in this
  // league. Surfaced as the tab's error state rather than a spinner that
  // never resolves.
  const unresolvableTeam = !poolName && !teamsLoading;
  // Seeded from the caller when it has already resolved this team's
  // color. The fetch below still runs and returns the same cached value;
  // what this avoids is the first frame painting the placeholder grey and
  // then snapping to the team's color a tick later — visible on every
  // entry, and directly against the point of the grid's expand animation.
  const [teamColor, setTeamColor] = useState<string | null>(params.accent || null);

  // The header is a large field rather than a small mark, so it reads at
  // any lightness — but the accent bars on the rows below it are the same
  // color, and lifting only those would put two shades of one team's
  // color on a single screen. Adjusting here keeps them the same color.
  // A seeded `params.accent` has already been through this on the way out
  // of the badge; `visibleOn` is idempotent, so that costs nothing. The
  // title's ink below is measured against the band (`inkOn`) rather than
  // assumed white, for the colours the floor leaves light — the badge that
  // grew into this screen made the same call on the same value.
  const shownColor = visibleOn(teamColor, theme.background);

  // The whole pool rather than just its articles: the News tab's empty
  // state reads `coverage` to say *why* it's empty.
  // `recent` is what the News tab shows: the pool capped at a week (see
  // withinFeedWindow). Computed here, when the pool lands, because reading
  // the clock during render is impure. `articles` stays whole; the player
  // screen matches a player's name against the same whole pool.
  const news = useAsync<TeamNewsPool & { recent: Article[] }>(async () => {
    const pool = await fetchTeamNewsPoolWithStore(params.id, poolName, league);
    return { ...pool, recent: withinFeedWindow(pool.articles, Date.now()) };
  });

  // `checkedAt` is read here, when the schedule lands, for the same reason
  // `recent` is above: the schedule tab decides which game is today's, and
  // reading the clock during render is impure.
  const schedule = useAsync<TeamSchedule & { checkedAt: number }>(async (publish) => {
    const { games, postseasonMissing } = await fetchTeamSchedule(params.id, league);
    const checkedAt = Date.now();
    publish({ games, postseasonMissing, checkedAt });

    // Odds for just the next few upcoming games — fetching every game
    // on the schedule (a dozen-plus separate requests) was overkill
    // and most of those games don't have a line posted yet anyway.
    // By state rather than `completed`: a canceled or postponed game is never
    // completed, and ESPN still answers with a line for it.
    const upcoming = games.filter((g) => g.state !== 'post').slice(0, 5);
    const oddsByGameId = new Map(
      await Promise.all(
        upcoming.map(async (game) => [game.id, await fetchGameOdds(game.id, league).catch(() => null)] as const),
      ),
    );
    return {
      games: games.map((g) => (oddsByGameId.has(g.id) ? { ...g, odds: oddsByGameId.get(g.id)! } : g)),
      postseasonMissing,
      checkedAt,
    };
  });

  const roster = useAsync<RosterData>(async () => {
    // Picked once and handed to everything that names a season: the tab's
    // header, the leaders fetch, and the stats of any player a leader opens.
    // Read here, not in render, for the reason `recent` is: it reads the clock.
    const season = lastCompletedSeason(league);
    const [players, leaders] = await Promise.all([
      fetchTeamRoster(params.id, league),
      fetchTeamStatLeaders(params.id, league, season),
    ]);
    return { players, leaders, season };
  });

  useEffect(() => {
    let cancelled = false;
    fetchTeamColor(params.id, league).then((color) => {
      if (!cancelled) setTeamColor(color);
    });
    return () => {
      cancelled = true;
    };
  }, [params.id, league]);

  // Each tab's data loads only the first time that tab is opened, not all
  // three up front — the schedule tab in particular fires one odds request
  // per upcoming game, and doing that (plus news plus roster) all at once
  // on mount was slow and stole bandwidth from whatever screen you tapped
  // into next (e.g. a player's news). load() is a no-op once a tab's data
  // has arrived, so re-running this on every tab change is free.
  // Only the news pool waits on `poolName` — the schedule and roster key off
  // the id alone, so they load on a deep link's first pass like always. Once
  // the team list arrives the name lands here as a dependency change and the
  // pool loads then; load() is a no-op if it already ran, so the ordinary
  // path (name in the params from the start) is unchanged.
  useEffect(() => {
    if (tab === 'news' && poolName) news.load();
    if (tab === 'schedule') schedule.load();
    if (tab === 'players') roster.load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, params.id, poolName, league]);

  // Classified and tagged once here, so every card has its badges
  // whether or not a filter is active. Tagged against the whole league
  // because this team's pool carries stories about its opponents and
  // neighbours too.
  const classifiedNews = useMemo(
    () => withTeamMentions(withClaimTypes(news.data?.recent ?? []), teams),
    [news.data, teams],
  );

  // Filter, cluster, balance — see the note on the home feed for why the
  // order matters.
  const visibleNews = useMemo(
    () =>
      balanceBySource(
        leadsWithDuplicates(clusterArticles(filterByClaimType(classifiedNews, claimFilter))),
      ),
    [classifiedNews, claimFilter],
  );

  const boards = useMemo(
    () => (roster.data ? leaderBoards(roster.data.leaders, roster.data.players, league) : []),
    [roster.data, league],
  );

  const openArticle = (article: Article & { claimType?: ClaimType }) => {
    router.push({
      pathname: '/article',
      params: {
        title: article.title,
        link: article.link,
        source: article.author ? `${article.source} · ${article.author}` : article.source,
        publishedAt: article.publishedAt ?? '',
        description: article.description,
        imageUrl: article.imageUrl ?? '',
        claimType: article.claimType ?? '',
      },
    });
  };

  const openPlayer = ({ player, matchesSurname }: LeaderEntry) => {
    router.push({
      pathname: '/player/[id]',
      params: {
        id: player.id,
        fullName: player.fullName,
        // firstName as well as fullName because ESPN's fullName can carry a
        // middle name or suffix no article writes, and both screens have to
        // match on the same forms to agree on the same articles.
        firstName: player.firstName,
        lastName: player.lastName,
        // Whether this surname is specific enough to match on its own (it
        // isn't, when a teammate shares it) is a roster question, and only
        // this screen has the roster.
        surnameMatch: matchesSurname ? '1' : '0',
        jersey: player.jersey ?? '',
        position: player.position ?? '',
        headshotUrl: player.headshotUrl ?? '',
        teamId: params.id,
        // The season of the leaders on the card you tapped, so the player's
        // stats name the same year the card did.
        season: roster.data ? String(roster.data.season) : '',
        // The resolved names, not the raw params: arriving here by deep link
        // the params are empty, and the player screen fetches this same pool
        // — with the same consequence for an empty name as above.
        teamName: name,
        teamShortName: shortName,
        // The league this screen resolved, not the raw param: if that was
        // absent and this screen fell back, the player screen should land on
        // the same league rather than re-deriving it from nothing.
        leagueId: league.id,
      },
    });
  };

  return (
    <ThemedView style={styles.flex}>
      {/*
        No headerRight: iOS 26 wraps every native-header item in a circular
        glass disc, so the bare mark there read as a button that does
        nothing — the same tester report the article screen fixed by
        dropping its logo. This screen keeps the flag, but on the band
        below, where no system chrome dresses it up as a control.
      */}
      <Stack.Screen
        options={{
          title: shortName || name,
          headerBackTitle: 'Teams',
        }}
      />
      <SafeAreaView style={styles.flex} edges={['bottom']}>
        <View style={[styles.header, { backgroundColor: shownColor ?? theme.backgroundElement }]}>
          <View style={styles.brandMark}>
            <Logo size={16} color={shownColor ? inkOn(shownColor) : theme.text} />
          </View>
          {logoUrl ? (
            <View style={styles.logoChip}>
              <Image source={{ uri: logoUrl }} style={styles.logo} contentFit="contain" />
            </View>
          ) : null}
          <ThemedText
            type="title"
            style={[styles.teamName, { color: shownColor ? inkOn(shownColor) : theme.text }]}>
            {name}
          </ThemedText>
        </View>

        <TabBar tabs={TABS} active={tab} onChange={setTab} />

        {tab === 'news' ? (
          <NewsTab
            articles={visibleNews}
            loading={news.data === null && !news.error && !unresolvableTeam}
            error={news.error || unresolvableTeam}
            coverage={news.data?.coverage}
            claimFilter={claimFilter}
            onChangeClaim={setClaimFilter}
            onOpenArticle={openArticle}
            accentColor={teamColor}
          />
        ) : null}

        {tab === 'schedule' ? (
          <ScheduleTab
            games={schedule.data?.games ?? null}
            postseasonMissing={schedule.data?.postseasonMissing ?? false}
            checkedAt={schedule.data?.checkedAt ?? 0}
            loading={schedule.data === null && !schedule.error}
            error={schedule.error}
            accentColor={teamColor}
            onOpenGame={(game) =>
              router.push({
                pathname: '/game/[id]',
                params: { id: game.id, leagueId: league.id, teamId: params.id },
              })
            }
          />
        ) : null}

        {tab === 'players' ? (
          <PlayersTab
            boards={boards}
            season={roster.data?.season ?? 0}
            // Not `unresolvableTeam`: that is about the news pool's name,
            // and the roster and leaders key off the id alone.
            loading={roster.data === null && !roster.error}
            error={roster.error}
            onOpenPlayer={openPlayer}
          />
        ) : null}
      </SafeAreaView>
    </ThemedView>
  );
}

const styles = StyleSheet.create({
  flex: {
    flex: 1,
  },
  header: {
    alignItems: 'center',
    gap: Spacing.two,
    paddingTop: Spacing.four,
    paddingBottom: Spacing.three,
    paddingHorizontal: Spacing.three,
  },
  brandMark: {
    position: 'absolute',
    top: Spacing.two,
    right: Spacing.three,
  },
  logoChip: {
    width: 56,
    height: 56,
    backgroundColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
  },
  logo: {
    width: 44,
    height: 44,
  },
  teamName: {
    fontSize: 18,
    lineHeight: 24,
    fontWeight: '700',
    textAlign: 'center',
    textTransform: 'uppercase',
    letterSpacing: 0.2,
  },
});
