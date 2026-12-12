import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { CheckmarkRegular, DismissRegular, ErrorCircleRegular, RecordStopRegular, WindowConsoleRegular } from '@fluentui/react-icons';
import type { AppLead, JobSummary, LeadApproval, LeadEntry, Snapshot } from './types.ts';
import { actions, answerKey, request, requestOnce } from './api.ts';
import { effortName, leadModel, leadStatus, NAMES, projectOf } from './model.ts';
import { board, mergeEntries } from './store.ts';
import { ActionStatus, ask, Chip, Composer, CopyButton, Icon, Segmented, useAction, useDraft, useLanguage } from './ui.tsx';
import { DetailPanel, Facts, ReportText } from './JobDrawer.tsx';
import { JobRow, leadStateLabel, MissionTrack } from './Missions.tsx';
import { t, translated } from './i18n.ts';

/** One command a lead asks to run, answered only here, in Needs You, or in an app: a lead never approves its own. */
export function LeadAsk({ lead, approval }: { lead: AppLead; approval: LeadApproval }) {
  const key = answerKey(lead.id, approval.id);
  const state = useAction(key);
  const live = useSyncExternalStore(board.subscribe, () => board.getSnapshot().connection === 'live');
  const locked = state.pending || state.accepted || !live;
  const decide = (decision: 'approve' | 'deny' | 'allow_for_lead') => void actions.run(key, async () => {
    board.receive('lead', withoutEntries(await request<AppLead>(`/api/leads/${lead.id}/decide`, { approvalId: approval.id, decision })));
  });
  return (
    <div className="answer">
      <p className="headline selectable">{approval.reason || t('The lead wants to use {tool}', { tool: approval.tool })}</p>
      <pre className="ask-input selectable">{approval.detail}</pre>
      <div className="answer-actions" data-approval>
        <ActionStatus actionKey={key} />
        <button disabled={locked} onClick={() => decide('deny')}><Icon icon={DismissRegular} />{t('Deny')}</button>
        {approval.canAllowForLead && <button disabled={locked} title={t('Allow this exact command for the rest of this conversation')} onClick={() => decide('allow_for_lead')}>{t('Allow for This Conversation')}</button>}
        <button className="prominent" disabled={locked} onClick={() => decide('approve')}><Icon icon={CheckmarkRegular} />{t('Allow')}</button>
      </div>
    </div>
  );
}
/** A lead's own routes answer with its conversation, which the panel keeps apart from the list the stream updates. */
function withoutEntries(answer: AppLead & { entries?: LeadEntry[] }): AppLead {
  const { entries: _, ...lead } = answer;
  return lead;
}

const DECISIONS = translated(() => ({ approved: t('Allowed'), allowed: t('Allowed'), denied: t('Denied'), expired: t('No longer needed') }));
const Entry = memo(function Entry({ entry, lead, news, openJob }: {
  entry: LeadEntry;
  lead: AppLead;
  /** The jobs a "crew" entry is about. Its own text is written for the lead, so the jobs are named instead. */
  news?: JobSummary[];
  openJob: (id: string) => void;
}) {
  useLanguage();
  if (entry.kind === 'user') {
    return (
      <li className="turn" data-from="user">
        <p className="selectable">{entry.text}</p>
        {(entry.images || entry.queued) && (
          <span className="caption secondary">
            {[entry.images && (entry.images === 1 ? t('1 image') : t('{count} images', { count: entry.images })), entry.queued && t('Queued')].filter(Boolean).join(' · ')}
          </span>
        )}
      </li>
    );
  }
  if (entry.kind === 'lead') return <li className="turn selectable" data-from="lead"><ReportText text={entry.text} /></li>;
  if (entry.kind === 'error') return <li className="turn error selectable" role="alert"><Icon icon={ErrorCircleRegular} size={14} /><span>{entry.text}</span></li>;
  if (entry.kind === 'crew') {
    return (
      <li className="turn" data-from="crew">
        {news?.length
          ? news.map((job) => <button className="link" key={job.id} data-opens-panel="" onClick={() => openJob(job.id)}>{job.title}</button>)
          : <span>{t('News from Crew')}</span>}
      </li>
    );
  }
  const approval = lead.approvals.find((item) => item.id === entry.approvalId);
  if (approval) return <li className="turn" data-from="ask"><LeadAsk lead={lead} approval={approval} /></li>;
  return (
    <li className="turn" data-from="crew">
      <span>{entry.decision ? DECISIONS()[entry.decision] : t('Answered')}</span>
      <code className="selectable" title={entry.detail}>{entry.detail}</code>
    </li>
  );
});

function Conversation({ lead, entries, jobs, openJob }: { lead: AppLead; entries: LeadEntry[]; jobs: JobSummary[]; openJob: (id: string) => void }) {
  const list = useRef<HTMLOListElement>(null);
  const atEnd = useRef(true);
  // Kept at the newest entry, unless the reader has scrolled back.
  useEffect(() => {
    const scroller = list.current?.closest('.detail-scroll');
    if (!scroller) return;
    const note = () => { atEnd.current = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 48; };
    scroller.addEventListener('scroll', note);
    return () => scroller.removeEventListener('scroll', note);
  }, []);
  useLayoutEffect(() => {
    const scroller = list.current?.closest('.detail-scroll');
    if (scroller && atEnd.current) scroller.scrollTop = scroller.scrollHeight;
  }, [entries, lead.state, lead.approvals]);
  const shown = new Set(entries.flatMap((entry) => (entry.kind === 'approval' ? [entry.approvalId] : [])));
  const busy = lead.state === 'working' || lead.state === 'starting';
  return (
    <ol className="conversation" ref={list} aria-label={t('Conversation')}>
      {entries.map((entry) => (
        <Entry key={entry.seq} entry={entry} lead={lead} openJob={openJob} news={entry.kind === 'crew' ? jobs.filter((job) => entry.jobs.includes(job.id)) : undefined} />
      ))}
      {/* An approval can arrive before its entry does. */}
      {lead.approvals.filter((item) => !shown.has(item.id)).map((item) => <li className="turn" data-from="ask" key={item.id}><LeadAsk lead={lead} approval={item} /></li>)}
      {lead.state === 'failed' && lead.error && entries.at(-1)?.kind !== 'error' && (
        <li className="turn error selectable" role="alert"><Icon icon={ErrorCircleRegular} size={14} /><span>{lead.error}</span></li>
      )}
      {busy && <li className="turn caption secondary answering"><i className="dots" aria-hidden="true" />{lead.phase || t('Working')}</li>}
    </ol>
  );
}

type Tab = 'conversation' | 'plan' | 'jobs';
/** An app lead's panel: the conversation with it, its missions, and the jobs it handed out. */
export function LeadPanel({ id, state, close, openJob }: { id: string; state: Snapshot; close: () => void; openJob: (id: string) => void }) {
  useLanguage();
  const lead = state.leads?.find((item) => item.id === id);
  const [tab, setTab] = useState<Tab>('conversation');
  const [fetched, setFetched] = useState<LeadEntry[]>([]);
  const [error, setError] = useState('');
  const { revision } = state;
  useEffect(() => {
    const abort = new AbortController();
    request<AppLead & { entries: LeadEntry[] }>(`/api/leads/${id}`, undefined, abort.signal).then((answer) => {
      setFetched(answer.entries);
      setError('');
    }, (cause: Error) => { if (!abort.signal.aborted) setError(cause.message); });
    return () => abort.abort();
  }, [id, revision]);
  const streamed = state.leadLog?.[id];
  const entries = useMemo(() => (streamed ? mergeEntries(fetched, streamed) : fetched), [fetched, streamed]);
  const replyKey = `lead:${id}`;
  const [draft, setDraft] = useDraft(replyKey);
  const actKey = `lead-act:${id}`;
  const acting = useAction(actKey);
  if (!lead) {
    return <DetailPanel label={t('Lead details')} close={close}><p className="secondary">{state.connection === 'live' ? t('This lead is no longer on record.') : t('Loading…')}</p></DetailPanel>;
  }
  const live = state.connection === 'live';
  const open = lead.state === 'working' || lead.state === 'starting' || lead.state === 'waiting';
  const missions = state.missions.filter((mission) => lead.session !== null && mission.owner === lead.session).sort((a, b) => b.createdAt - a.createdAt);
  const owned = new Set(missions.map((mission) => mission.id));
  const jobs = state.jobs.filter((job) => (job.mission && owned.has(job.mission)) || (lead.session && job.lead === lead.session)).sort((a, b) => b.createdAt - a.createdAt);
  const act = (route: 'stop' | 'release') => void actions.run(actKey, async () => {
    const answer = await request<AppLead | { lead: AppLead }>(`/api/leads/${id}/${route}`, {});
    board.receive('lead', withoutEntries('lead' in answer ? answer.lead : answer));
  }, { once: false, done: '' });
  const release = async () => {
    if (await ask(t('Continue in a terminal?'), t('Continue'), t('You can no longer reply to this lead from here.'))) act('release');
  };
  return (
    <DetailPanel
      label={lead.title}
      close={close}
      chip={<Chip state={leadStatus(lead)}>{leadStateLabel(lead)}</Chip>}
      title={lead.title}
      subtitle={[NAMES[lead.host], leadModel(lead, state), (lead.resolvedEffort ?? lead.effort) && effortName((lead.resolvedEffort ?? lead.effort)!)].filter(Boolean).join(' · ')}
      actions={
        open ? (
          <button className="icon" disabled={!live || acting.pending} aria-label={t('Stop')} title={t('Stop')} onClick={() => act('stop')}><Icon icon={RecordStopRegular} /></button>
        ) : lead.state !== 'stopped' && lead.session && (
          <button className="icon" disabled={!live || acting.pending} aria-label={t('Continue in Terminal')} title={t('Continue in Terminal')} onClick={() => void release()}><Icon icon={WindowConsoleRegular} /></button>
        )
      }
      bar={
        <Segmented<Tab>
          label={t('Lead details')}
          value={tab}
          options={[['conversation', t('Conversation')], ['plan', t('Plan')], ['jobs', jobs.length ? t('Jobs {count}', { count: jobs.length }) : t('Jobs')]]}
          onChange={setTab}
        />
      }
      foot={
        <>
          <ActionStatus actionKey={actKey} />
          {lead.state === 'stopped' ? (
            lead.session && (
              <div className="lead-released">
                <span className="caption secondary">{t('Continues in a terminal')}</span>
                <CopyButton text={lead.host === 'codex' ? `codex resume ${lead.session}` : `claude --resume ${lead.session}`}>{t('Resume Command')}</CopyButton>
              </div>
            )
          ) : (
            <>
              <Composer
                label={t('Reply')}
                placeholder={t('Reply to the lead')}
                actionKey={replyKey}
                enterSends
                disabled={!live}
                draft={draft}
                setDraft={setDraft}
                onSend={async (text) => board.receive('lead', withoutEntries(await requestOnce<AppLead>(`/api/leads/${id}/messages`, { text })))}
              />
              <ReplyError actionKey={replyKey} />
            </>
          )}
        </>
      }
    >
      {tab === 'conversation' ? (
        <>
          {error && <p className="error" role="alert">{error}</p>}
          <Conversation lead={lead} entries={entries} jobs={state.jobs} openJob={openJob} />
        </>
      ) : tab === 'plan' ? (
        <>
          {missions.map((mission) => (
            <section className="detail-section" key={mission.id} aria-label={mission.title}>
              <h3>{mission.title}</h3>
              <MissionTrack mission={mission} />
              {mission.tasks && mission.tasks.length > 0 && (
                <ul className="lead-tasks">
                  {mission.tasks.filter((task) => task.state !== 'dropped').map((task) => (
                    <li key={task.id} data-state={task.state}><i aria-hidden="true" /><span>{task.title}</span><span className="caption secondary">{TASK_STATES()[task.state] ?? task.state}</span></li>
                  ))}
                </ul>
              )}
            </section>
          ))}
          {!missions.length && <p className="secondary">{t('No mission yet.')}</p>}
          <Facts facts={[[t('Project'), projectOf(lead)], [t('Turns'), String(lead.turns)]]} />
        </>
      ) : (
        <div className="rows">
          {jobs.map((job, index) => <JobRow key={job.id} job={job} openJob={openJob} index={index} />)}
          {!jobs.length && <p className="secondary">{t('No jobs yet.')}</p>}
        </div>
      )}
    </DetailPanel>
  );
}
const TASK_STATES = translated((): Record<string, string> => ({ todo: t('To do'), doing: t('Working'), done: t('Done') }));

/** Only a failure: the message appearing in the conversation says it was sent. */
function ReplyError({ actionKey }: { actionKey: string }) {
  const state = useAction(actionKey);
  return state.tone === 'failed' ? <p className="error caption" role="alert">{state.text}</p> : null;
}
