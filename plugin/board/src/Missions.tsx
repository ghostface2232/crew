import { memo, useMemo, useState, useSyncExternalStore } from 'react';
import type { CSSProperties } from 'react';
import { board } from './store.ts';
import {
  BranchRequest16Regular, BranchRequestClosed16Regular, CheckmarkCircleRegular, CheckmarkRegular,
  ChevronDown16Regular, ChevronDownRegular, ChevronRight16Regular, Clock16Regular, DismissCircleRegular,
  GaugeRegular, Merge16Regular, MoreHorizontalRegular,
} from '@fluentui/react-icons';
import type { AppLead, JobSummary, BoardPull, ClaudeSession, Mission, PresetName, Snapshot } from './types.ts';
import { actions, request } from './api.ts';
import {
  agentSummary, elapsed, jobLabel, jobRole, leadStatus, missionJobStep, missionLooksFinished, missionStep, missionStopPosition,
  missionStops, NAMES, pullIsStale, pullStatuses, roleLabel, sessionAgent,
} from './model.ts';
import { ActionStatus, AgentMark, Chip, Collapse, Elapsed, Icon, Menu, StatusIcon, sameItems, useAction, useFade, useClock, useLanguage } from './ui.tsx';
import { t, translated } from './i18n.ts';
import { ReportText } from './Report.ts';

export const jobStatusState = (job: JobSummary) => (job.stalled ? 'stalled' : job.state);
/** What a job is, as the app names it in a row: its role, or Question for a question. */
export function jobKind(job: JobSummary, state: Pick<Snapshot, 'roleInfo'>) {
  return job.debate ? t('Debate') : job.ask ? t('Question') : roleLabel(state, jobRole(job));
}
export const missionStateLabel = (state: Mission['state']) =>
  ({ active: t('Active'), done: t('Done'), abandoned: t('Abandoned') })[state] ?? state;
export const sessionStateLabel = (session: ClaudeSession) => session.stalled
  ? t('May be stuck')
  : ({ working: t('Working'), waiting: t('Waiting'), idle: t('Idle'), error: t('Error') })[session.state] ?? session.state;

export const leadStateLabel = (lead: AppLead) =>
  ({ starting: t('Working'), working: t('Working'), waiting: t('Needs you'), idle: t('Idle'), stopped: t('Released'), failed: t('Failed') })[lead.state];
/** What a lead last said or is doing, in one line: what it needs from the user first. */
export const leadLine = (lead: AppLead) =>
  lead.approvals.length ? t('Asks to run {command}', { command: lead.approvals[0].detail.split('\n')[0] })
    : lead.state === 'failed' && lead.error ? lead.error
      : lead.latest || lead.phase;

/** A lead with no open mission, such as one that has just started or answers a question. */
export const LeadCard = memo(function LeadCard({ lead, model, projectName, selected, openLead, index }: {
  lead: AppLead;
  model?: string;
  projectName?: string;
  selected: boolean;
  openLead: (id: string) => void;
  index: number;
}) {
  useLanguage();
  const line = leadLine(lead);
  return (
    <section
      className="card mission lead-card"
      data-lead={lead.id}
      data-flip={`lead:${lead.id}`}
      data-opens-panel=""
      data-selected={selected || undefined}
      style={{ '--i': index } as CSSProperties}
      onClick={() => openLead(lead.id)}
    >
      <div className="mission-head">
        <span className="mission-lead"><AgentMark agent={lead.host} size={20} /></span>
        <div className="mission-heading">
          <button className="title need-title" title={lead.title} onClick={(event) => { event.stopPropagation(); openLead(lead.id); }}>{lead.title}</button>
          <p className="mission-meta" title={lead.root}>
            {[t('Led by {agent}', { agent: NAMES[lead.host] }), model, projectName].filter(Boolean).join(' · ')}{' · '}<Elapsed start={lead.startedAt} end={lead.state === 'idle' ? lead.activeAt : undefined} />
          </p>
        </div>
        <Chip state={leadStatus(lead)}>{leadStateLabel(lead)}</Chip>
      </div>
      {line && <p className="lead-line"><span className="secondary">{t('Lead')}</span> {line}</p>}
    </section>
  );
});

/** A job: the agent's mark leads, the kind and phase follow the title, then status and time. */
export const JobRow = memo(function JobRow({ job, selected, openJob, kind, index = 0 }: {
  job: JobSummary;
  selected?: boolean;
  openJob: (id: string) => void;
  kind?: string;
  index?: number;
}) {
  useLanguage();
  const active = job.endedAt == null;
  const detail = [
    kind ?? (job.debate ? t('Debate') : job.ask ? t('Question') : null),
    job.error?.message ?? (active ? job.phase : null),
    job.runsApp ? t('Runs the app') : null,
    job.exclusive ? t('Runs alone') : null,
  ].filter(Boolean).join(' · ');
  return (
    <button
      className="job-row"
      data-job={job.id}
      data-flip={`job:${job.id}`}
      data-opens-panel=""
      data-state={jobStatusState(job)}
      data-waiting={job.state === 'waiting' ? '' : undefined}
      aria-current={selected || undefined}
      aria-description={NAMES[job.agent]}
      style={{ '--i': index } as CSSProperties}
      onClick={() => openJob(job.id)}
    >
      <span className="row-mark" title={NAMES[job.agent]}><AgentMark agent={job.agent} size={16} /></span>
      <span className="job-row-text">
        <b>{job.title}</b>
        {detail && <span data-error={job.error ? '' : undefined} key={detail} className="swap">{detail}</span>}
      </span>
      <span className="job-row-time"><Elapsed start={job.createdAt} end={job.endedAt} /></span>
      <StatusIcon state={jobStatusState(job)} label={jobLabel(job)} />
      <Icon icon={ChevronRight16Regular} className="row-chevron" />
    </button>
  );
});

type SessionAgent = ClaudeSession['agents'][number];

/** Sub-agents, each as what it is and what it is doing, with how long it has run. */
export function SessionAgents({ agents, label }: { agents: SessionAgent[]; label: string }) {
  return (
    <ul className="session-agents" aria-label={label}>
      {agents.map((agent) => (
        <li key={agent.id}>
          <span>
            <span title={agent.title}>{agent.title}</span>
            <span className="caption secondary" title={agent.phase}>{agent.phase}</span>
          </span>
          <span className="caption secondary"><Elapsed start={agent.startedAt} /></span>
        </li>
      ))}
    </ul>
  );
}

/**
 * One square per agent of a run, finished ones first and running ones pulsing after them. The total is not known
 * ahead, so there are no empty squares for agents to come; past STRIP_LIMIT, the oldest finished ones give way to a count.
 */
const STRIP_LIMIT = 30;
function WorkflowStrip({ done, running }: { done: number; running: number }) {
  const shownRunning = Math.min(running, STRIP_LIMIT);
  const shownDone = Math.min(done, STRIP_LIMIT - shownRunning);
  const hidden = done + running - shownDone - shownRunning;
  return (
    <span className="workflow-strip" aria-hidden="true">
      {hidden > 0 && <small>+{hidden}</small>}
      {Array.from({ length: shownDone }, (_, index) => <i key={`d${index}`} />)}
      {Array.from({ length: shownRunning }, (_, index) => <i key={`r${index}`} data-running="" style={{ '--i': index } as CSSProperties} />)}
    </span>
  );
}

/** A workflow run, which can hold dozens of agents: the first few by stage, and the rest on request. */
export function SessionWorkflow({ run, agents }: { run: ClaudeSession['workflows'][number]; agents: SessionAgent[] }) {
  const [expanded, setExpanded] = useState(false);
  const fadeName = useFade<HTMLSpanElement>(run.name);
  const visible = expanded ? agents : agents.slice(0, 5);
  // Grouped after the cut, so the folded view keeps start order across stages; one stage needs no headings.
  const staged = new Set(agents.map((agent) => agent.stage)).size > 1;
  const groups = new Map<string, SessionAgent[]>();
  for (const agent of visible) groups.set(agent.stage ?? '', [...(groups.get(agent.stage ?? '') ?? []), agent]);
  return (
    <section className="detail-section session-workflow" aria-label={run.name}>
      <h3>
        <span className="fade-line" ref={fadeName} title={run.name}>{run.name}</span>
        <span className="caption secondary digits"><Elapsed start={run.startedAt} end={agents.length ? undefined : run.activeAt} /></span>
      </h3>
      <p className="session-workflow-counts caption secondary">
        <WorkflowStrip done={run.done} running={agents.length} />
        <span>{t('{running} running · {done} done', { running: agents.length, done: run.done })}</span>
      </p>
      {agents.length === 0 && <p className="callout secondary">{t('No agent running: between phases, or finished.')}</p>}
      {[...groups].map(([stage, group]) => (
        <div className="session-stage" key={stage}>
          {staged && stage && <p className="caption secondary" title={stage}>{stage}</p>}
          <SessionAgents agents={group} label={staged && stage ? `${run.name}: ${stage}` : run.name} />
        </div>
      ))}
      {agents.length > 5 && (
        <button className="reveal-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? t('Show fewer agents') : t('Show all {count} agents', { count: agents.length })}
        </button>
      )}
    </section>
  );
}

/** A lead session as a row like a job's, opening its own detail panel. */
export const SessionRow = memo(function SessionRow({ session, selected, openSession }: { session: ClaudeSession; selected?: boolean; openSession: (id: string) => void }) {
  useLanguage();
  // The mark names the agent, so the detail line says only what the session is doing.
  const detail = [session.waitingFor ?? (session.state === 'idle' ? null : session.phase), session.inTool ? t('Running a tool') : null, agentSummary(session)]
    .filter(Boolean).join(' · ');
  return (
    <button
      className="job-row"
      data-session={session.id}
      data-flip={`session:${session.id}`}
      data-opens-panel=""
      data-state={session.stalled ? 'stalled' : session.state}
      data-waiting={session.state === 'waiting' ? '' : undefined}
      aria-current={selected || undefined}
      aria-description={NAMES[sessionAgent(session)]}
      onClick={() => openSession(session.id)}
    >
      <span className="row-mark"><AgentMark agent={sessionAgent(session)} size={16} /></span>
      <span className="job-row-text">
        <b>{session.title}</b>
        {detail && <span key={detail} className="swap">{detail}</span>}
      </span>
      {/* An idle session stops its clock at its last activity. */}
      <span className="job-row-time"><Elapsed start={session.startedAt} end={session.state === 'idle' ? session.activeAt : undefined} /></span>
      <StatusIcon state={session.stalled ? 'stalled' : session.state} label={sessionStateLabel(session)} />
      <Icon icon={ChevronRight16Regular} className="row-chevron" />
    </button>
  );
});

/** A mission's stops as a segmented bar, as the app's track is: one segment a stop, its name under it. */
export const MissionTrack = memo(function MissionTrack({ mission }: { mission: Mission }) {
  useLanguage();
  const stops = missionStops(mission);
  const at = missionStep(mission);
  const active = mission.state === 'active';
  return (
    <ol
      className="track"
      // One element for assistive technology, as the app's track is.
      role="img"
      data-state={mission.state}
      aria-label={
        mission.state === 'done'
          ? t('Done, all {count} steps passed', { count: stops.length })
          : t('Step {step} of {count}, {name}', { step: at + 1, count: stops.length, name: String(stops[at]?.name) })
      }
    >
      {stops.map(({ name }, index) => {
        const position = missionStopPosition(mission, index);
        // An ended mission's step it stopped on is filled, not left to do.
        const pos = !active && mission.state !== 'done' && index === at ? 'stopped' : position;
        return (
          <li
            key={index}
            data-pos={pos}
            // A done mission's last step is not bolded, as it is past like the others.
            data-current={index === at && (active || pos !== 'past') ? '' : undefined}
            aria-hidden="true"
          >
            {/* A name the lead gave can be longer than its segment, and in a long plan a segment is narrower than any name. */}
            <span className="track-name" title={name}>{name}</span>
          </li>
        );
      })}
    </ol>
  );
});

/** Open or closed per mission, kept across pages and layout changes, as the app keeps it. */
const expandedMissions = new Map<string, boolean>();
/** A mission with more jobs than this lets each stage fold; the user's choice per stage is kept as a mission's is. */
const FOLD_STAGES_AFTER = 1;
/** A stage with this many jobs or fewer stays open by default, as reopening each one would cost more than it saves. */
const STAGE_OPENS_UP_TO = 3;
const openStages = new Map<string, boolean>();
/** Wrap-ups the user opened or folded, per mission, kept as a mission's state is; folded by default. */
const openSummaries = new Map<string, boolean>();
const PRESETS = translated((): [PresetName | null, string][] => [[null, t('Default')], ['economy', t('Economy')], ['balanced', t('Balanced')], ['best', t('Best')]]);

/** A chip that names a pull request's most urgent status and counts the others the lead must act on; it opens the pull request. */
function MissionPull({ pull }: { pull: BoardPull }) {
  const statuses = pullStatuses(pull);
  const checked = useClock((now) => pullIsStale(pull, now) ? elapsed(now - pull.checkedAt) : '', pull.state === 'open');
  const stale = Boolean(checked);
  // A failed read leaves the last statuses in doubt, so the chip names the failure in their place.
  const unread = stale && pull.error != null;
  const word = unread ? t('Could not be read') : statuses[0]?.word;
  const more = unread ? 0 : statuses.slice(1).filter((status) => status.needsLead).length;
  const details = [
    pull.title,
    ...statuses.map((status) => status.word),
    unread ? t('Could not be read') : null,
    stale ? t('Checked {time} ago', { time: checked }) : null,
  ].filter(Boolean).join(' · ');
  const glyph = pull.state === 'merged' ? Merge16Regular : pull.state === 'closed' ? BranchRequestClosed16Regular : BranchRequest16Regular;
  return (
    <a
      className="chip pull-chip"
      // Stale statuses keep their words but lose their color.
      data-state={stale ? '' : statuses[0]?.tone ?? ''}
      data-stale={stale || undefined}
      href={pull.url}
      target="_blank"
      rel="noreferrer"
      title={details}
      aria-label={details
        ? t('Pull request {repo} #{number}: {details}', { repo: pull.repo, number: pull.number, details })
        : t('Pull request {repo} #{number}', { repo: pull.repo, number: pull.number })}
    >
      <Icon icon={glyph} />
      <span className="digits">#{pull.number}</span>
      {word && <span>{word}</span>}
      {more > 0 && <span className="pull-more digits">+{more}</span>}
      {stale && (
        <>
          <Icon icon={Clock16Regular} />
          <span className="digits">{checked}</span>
        </>
      )}
    </a>
  );
}

export const MissionPanel = memo(function MissionPanel({
  mission,
  jobs,
  missionJobs,
  owner,
  lead,
  pulls,
  projectName,
  selected,
  openJob,
  openSession,
  appLead,
  leadModel,
  openLead,
  index = 0,
}: {
  mission: Mission;
  jobs: JobSummary[];
  missionJobs: JobSummary[];
  owner?: ClaudeSession;
  lead?: ClaudeSession;
  pulls?: BoardPull[];
  projectName?: string;
  selected: string;
  openJob: (id: string) => void;
  openSession: (id: string) => void;
  /** The lead when Crew runs it: the card then opens its conversation, and shows its latest line. */
  appLead?: AppLead;
  leadModel?: string;
  openLead?: (id: string) => void;
  index?: number;
}) {
  const language = useLanguage();
  const [expanded, setExpandedState] = useState(() => expandedMissions.get(mission.id) ?? mission.state === 'active');
  const setExpanded = (value: boolean) => {
    expandedMissions.set(mission.id, value);
    setExpandedState(value);
  };
  // Keyed by state as in the app: once a mission is abandoned, Mark Done takes a fresh lock.
  const key = `mission:${mission.id}:${mission.state}`;
  const action = useAction(key);
  // Stop names are translated, so a language change must rebuild them even when the mission object is the same.
  const stops = useMemo(() => missionStops(mission), [mission, language]);
  const jobsByStep = useMemo(() => {
    const groups = stops.map(() => [] as JobSummary[]);
    for (const job of jobs) groups[missionJobStep(mission, job, stops)]?.push(job);
    return groups;
  }, [mission, jobs, stops]);
  const at = missionStep(mission);
  // Missions from before the daemon recorded their lead fall back to their session while it is still known.
  const leadAgent = mission.lead ?? (owner ? sessionAgent(owner) : undefined);
  const tokens = jobs.reduce((sum, job) => sum + (job.tokens ?? 0), 0);
  const active = mission.state === 'active';
  const tasks = mission.tasks?.filter((task) => task.state !== 'dropped') ?? [];
  const meta = [
    tokens > 0 ? t('{count} tokens', { count: tokens.toLocaleString() }) : null,
    projectName,
    jobs.length === 1 ? t('1 job') : t('{count} jobs', { count: jobs.length }),
    tasks.length ? t('{done}/{total} tasks', { done: tasks.filter((task) => task.state === 'done').length, total: tasks.length }) : null,
    mission.preset ? PRESETS().find(([preset]) => preset === mission.preset)?.[1] ?? mission.preset : null,
  ].filter(Boolean).join(' · ');
  const live = useSyncExternalStore(board.subscribe, () => board.getSnapshot().connection === 'live');
  const locked = action.pending || action.accepted || !live;
  const update = (body: object, done: string) => void actions.run(key, () => request(`/api/missions/${mission.id}`, body), { done });
  const markDone = () => update({ done: true, ...(mission.state === 'abandoned' ? { reopen: true } : {}), outcome: 'Marked done on the board.' }, t('Marked done'));
  const stopTracking = () => update({ abandoned: true, outcome: 'Dismissed on the board.' }, t('Dismissed'));
  // A daemon without the role registry ignores a mission's preset.
  const presets = useSyncExternalStore(board.subscribe, () => Boolean(board.getSnapshot().roleInfo));

  const fadeTitle = useFade<HTMLElement>(mission.title);
  const foldsStages = jobs.length > FOLD_STAGES_AFTER;
  const [, setStagesVersion] = useState(0);
  const setOpenStage = (stageKey: string, value: boolean) => {
    openStages.set(stageKey, value);
    setStagesVersion((version) => version + 1);
  };
  const [summaryOpen, setSummaryOpenState] = useState(() => openSummaries.get(mission.id) ?? false);
  const setSummaryOpen = (value: boolean) => {
    openSummaries.set(mission.id, value);
    setSummaryOpenState(value);
  };
  return (
    <section
      className="card mission"
      data-key={mission.id}
      data-flip={`mission:${mission.id}`}
      data-state={mission.state}
      data-expanded={expanded || undefined}
      style={{ '--i': index } as CSSProperties}
      // A closed card opens from a click anywhere on it, as the app's does.
      data-opens-panel={appLead ? '' : undefined}
      data-selected={(appLead && selected === `lead:${appLead.id}`) || undefined}
      onClick={(event) => {
        if (!expanded && !appLead && !(event.target as Element).closest('a, button, [role="menu"]')) setExpanded(true);
      }}
    >
      <div
        className="mission-head"
        onClick={(event) => {
          if ((event.target as Element).closest('button, [role="menu"]')) return;
          if (appLead) openLead?.(appLead.id);
          else if (expanded) setExpanded(false);
        }}
      >
        {leadAgent && <span className="mission-lead"><AgentMark agent={leadAgent} size={20} /></span>}
        <div className="mission-heading">
          {appLead
            ? <h2><button className="title need-title fade-line" ref={fadeTitle} title={mission.title} onClick={() => openLead?.(appLead.id)}>{mission.title}</button></h2>
            : <h2 className="title selectable fade-line" ref={fadeTitle} title={mission.title}>{mission.title}</h2>}
          <MissionMeta mission={mission} meta={meta} lead={leadAgent} model={leadModel} />
        </div>
        {/* One group, so the status and the menu move to a line of their own together. */}
        <span className="mission-controls">
          {active && appLead && leadStatus(appLead) !== 'working' && leadStatus(appLead) !== 'idle'
            ? <Chip state={leadStatus(appLead)}>{leadStateLabel(appLead)}</Chip>
            : <Chip state={active ? 'running' : mission.state}>{missionStateLabel(mission.state)}</Chip>}
          {(active || mission.state === 'abandoned') && (
            <Menu label={t('Mission options')} icon={MoreHorizontalRegular}>
              <button role="menuitem" disabled={locked} onClick={markDone}>
                <Icon icon={CheckmarkCircleRegular} />
                {t('Mark Done')}
              </button>
              {active && (
                <button role="menuitem" disabled={locked} title={t('Stops tracking without marking done. Its jobs keep running.')} onClick={stopTracking}>
                  <Icon icon={DismissCircleRegular} />
                  {t('Stop Tracking')}
                </button>
              )}
              {active && presets && (
                <>
                  <hr />
                  <p className="menu-label" role="presentation">{t('Model Preset')}</p>
                  {PRESETS().map(([preset, name]) => (
                    <button
                      key={name}
                      role="menuitemradio"
                      aria-checked={(mission.preset ?? null) === preset}
                      disabled={locked}
                      title={t('Applies to new jobs only. Running jobs keep theirs.')}
                      // The meta line and the check show the choice, so only sending and failure are said.
                      onClick={() => void actions.run(key, () => request(`/api/missions/${mission.id}`, { preset }), { done: '', once: false })}
                    >
                      <Icon icon={(mission.preset ?? null) === preset ? CheckmarkRegular : GaugeRegular} />
                      {name}
                    </button>
                  ))}
                </>
              )}
            </Menu>
          )}
          <button
            className="icon"
            aria-expanded={expanded}
            aria-label={expanded ? t('Collapse mission') : t('Expand mission')}
            title={expanded ? t('Collapse') : t('Expand')}
            onClick={() => setExpanded(!expanded)}
          >
            <Icon icon={ChevronDownRegular} className="disclosure" />
          </button>
        </span>
      </div>
      {active && appLead && leadLine(appLead) && (
        <button className="lead-line" title={t('Open the conversation')} onClick={() => openLead?.(appLead.id)}>
          <span className="secondary">{t('Lead')}</span> {leadLine(appLead)}
        </button>
      )}
      <Collapse open={expanded} className="mission-body">
        {mission.notes?.map((note, noteIndex) => (
          <p className="mission-note selectable" key={`${note.at}:${noteIndex}`}>{note.text}</p>
        ))}
        <MissionTrack mission={mission} />
        <div className="stage-groups">
          {stops.map(({ name }, stopIndex) => {
            const mine = jobsByStep[stopIndex];
            const stageLead = active && stopIndex === at ? lead : undefined;
            if (!mine.length && !stageLead) return null;
            const stageKey = `${mission.id}:${stopIndex}`;
            // Until the user picks, a busy stage the mission has moved past folds away once nothing in it is live or chosen.
            const open = !foldsStages || (openStages.get(stageKey) ?? (
              mine.length <= STAGE_OPENS_UP_TO || stopIndex >= at || Boolean(stageLead) || mine.some((job) => job.endedAt == null || job.waiting || selected === job.id)
            ));
            return (
              <div className="rows" key={stopIndex}>
                <h3 className="stage-name">
                  {foldsStages ? (
                    <button
                      aria-expanded={open}
                      aria-label={mine.length === 1 ? t('{name}, 1 job', { name }) : t('{name}, {count} jobs', { name, count: mine.length })}
                      onClick={() => setOpenStage(stageKey, !open)}
                    >
                      {name}
                      <span className="digits">{mine.length}</span>
                      <Icon icon={ChevronDown16Regular} className="disclosure" />
                    </button>
                  ) : name}
                </h3>
                {/* Always wrapped, so rows are not mounted again when the mission starts folding. */}
                <Collapse open={open} className="rows">
                  {stageLead && <SessionRow session={stageLead} selected={selected === `session:${stageLead.id}`} openSession={openSession} />}
                  {mine.map((job, rowIndex) => (
                    <JobRow key={job.id} job={job} selected={selected === job.id} openJob={openJob} index={rowIndex} />
                  ))}
                </Collapse>
              </div>
            );
          })}
        </div>
        {mission.outcome && <p className="mission-outcome selectable">{mission.outcome}</p>}
        {mission.summary && mission.state === 'done' && (
          // Folded until asked for: with several finished cards open, each wrap-up in full buries the cards themselves.
          // Its label folds it as a stage's label folds its rows.
          <div className="rows mission-wrap-up">
            <h3 className="stage-name">
              <button aria-expanded={summaryOpen} onClick={() => setSummaryOpen(!summaryOpen)}>
                {t('Wrap-up')}
                <Icon icon={ChevronDown16Regular} className="disclosure" />
              </button>
            </h3>
            <Collapse open={summaryOpen}>
              <div className="mission-summary selectable" role="group" aria-label={t('Wrap-up')}>
                <ReportText text={mission.summary} />
              </div>
            </Collapse>
          </div>
        )}
      </Collapse>
      {/* Its menu holds Mark Done, so the card only says so. */}
      {active && !(appLead && leadStatus(appLead) === 'working') && <MissionHint mission={mission} jobs={missionJobs} owner={owner} />}
      <ActionStatus actionKey={key} />
      {!!pulls?.length && (
        <div className="mission-pulls">
          {pulls.map((pull) => <MissionPull key={pull.id} pull={pull} />)}
        </div>
      )}
    </section>
  );
}, (a, b) =>
  a.mission === b.mission && a.owner === b.owner && a.lead === b.lead &&
  a.projectName === b.projectName && a.index === b.index &&
  a.openJob === b.openJob && a.openSession === b.openSession &&
  a.appLead === b.appLead && a.leadModel === b.leadModel && a.openLead === b.openLead &&
  (a.selected === b.selected || (!(a.appLead && [a.selected, b.selected].includes(`lead:${a.appLead.id}`)) && !a.jobs.some((job) => job.id === a.selected || job.id === b.selected) &&
    (!a.lead || (a.selected !== `session:${a.lead.id}` && b.selected !== `session:${a.lead.id}`)))) &&
  sameItems(a.jobs, b.jobs) && sameItems(a.missionJobs, b.missionJobs) &&
  (a.pulls === b.pulls || Boolean(a.pulls && b.pulls && sameItems(a.pulls, b.pulls))),
);

function MissionMeta({ mission, meta, lead, model }: { mission: Mission; meta: string; lead?: keyof typeof NAMES; model?: string }) {
  const text = useClock((now) => elapsed((mission.endedAt ?? now) - mission.createdAt), mission.endedAt == null);
  const content = [lead ? t('Led by {agent}', { agent: NAMES[lead] }) : null, model, text, meta].filter(Boolean).join(' · ');
  const fade = useFade<HTMLParagraphElement>(content);
  return <p className="mission-meta fade-line" ref={fade} title={mission.root}>{content}</p>;
}

function MissionHint({ mission, jobs, owner }: { mission: Mission; jobs: JobSummary[]; owner?: ClaudeSession }) {
  const finished = useClock((now) => missionLooksFinished(mission, jobs, now, owner));
  return finished ? <span className="caption secondary mission-hint reveal">{t('Looks finished')}</span> : null;
}
