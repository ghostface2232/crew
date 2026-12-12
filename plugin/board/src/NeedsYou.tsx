import {
  ArrowUpRight16Filled, ChatMultipleRegular, CheckmarkCircleRegular, CheckmarkRegular, DismissRegular,
  SearchRegular,
} from '@fluentui/react-icons';
import { useSyncExternalStore } from 'react';
import type { CSSProperties, MouseEvent, ReactNode } from 'react';
import type { AppLead, JobSummary, ClaudeSession, LeadApproval } from './types.ts';
import { board } from './store.ts';
import { actions, answerKey, request } from './api.ts';
import { NAMES, projectOf, sessionAgent } from './model.ts';
import { ActionStatus, AgentMark, Composer, EmptyState, Icon, useAction, useDraft, Elapsed } from './ui.tsx';
import { t } from './i18n.ts';
import { LeadAsk } from './LeadPanel.tsx';
import { Columns, withCode } from './Overview.tsx';

/** The link that opens the session in its desktop app; a session in a terminal has none, Claude's or Codex's. */
export function sessionAppLink(session: ClaudeSession): string | null {
  const id = session.desktopId;
  if (!id) return null;
  if (sessionAgent(session) === 'codex') return /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id) ? `codex://threads/${id}` : null;
  return `claude://code/continue?session=${encodeURIComponent(id)}`;
}

/** Opens the session in its agent's desktop app, where its prompts are answered. */
export function OpenInAgent({ session, small }: { session: ClaudeSession; small?: boolean }) {
  const link = sessionAppLink(session);
  if (!link) return null;
  return (
    <button
      className={small ? 'caption small' : undefined}
      onClick={(event) => {
        // Keep clicks on this button from opening the card's detail panel.
        event.stopPropagation();
        window.location.href = link;
      }}
    >
      <Icon icon={ArrowUpRight16Filled} size={12} />
      {t('Open in {agent}', { agent: NAMES[sessionAgent(session)] })}
    </button>
  );
}

/** What a waiting Claude session asks beyond its headline: each question's choices, or the tool input an approval is for. */
export function ClaudeAsk({ session }: { session: ClaudeSession }) {
  const ask = session.ask;
  if (session.state !== 'waiting' || !ask) return null;
  if (ask.questions) {
    return (
      <div className="ask">
        {ask.questions.map((question, index) => (
          <div className="ask" key={index}>
            {/* The first question is the card's headline. */}
            {index > 0 && <p className="headline selectable">{withCode(question.question)}</p>}
            {question.options.length > 0 && (
              <ol className="choices" aria-label={question.multiSelect ? t('Choices, any number') : t('Choices')}>
                {question.options.map((option, n) => <li className="job-row choice selectable" key={n}>{option}</li>)}
              </ol>
            )}
          </div>
        ))}
      </div>
    );
  }
  return ask.input ? <pre className="ask-input selectable">{ask.input}</pre> : null;
}

/** AnswerView in the app: the request leads, then the reply controls. */
export function Answer({ job }: { job: JobSummary }) {
  const waiting = job.waiting;
  const key = answerKey(job.id, waiting?.id ?? '');
  const state = useAction(key);
  const [draft, setDraft] = useDraft(key);
  const live = useSyncExternalStore(board.subscribe, () => board.getSnapshot().connection === 'live');
  if (job.state !== 'waiting' || !waiting) return null;
  // The user left this job's approvals to the lead, so the request is shown without the means to settle it here.
  if (waiting.lead) {
    return (
      <div className="answer">
        <p className="headline selectable">{waiting.reason}</p>
        <p className="callout secondary">{t('The lead decides this request, as you asked.')}</p>
      </div>
    );
  }
  const locked = state.pending || state.accepted || !live;
  const reply = (body: object) => request(`/api/jobs/${job.id}/reply`, { ...body, request_id: waiting.id });
  type Decision = 'approve' | 'deny' | 'allow_for_job';
  const decide = (decision: Decision) => {
    // A draft typed before a quick reply goes along with it rather than being discarded.
    const note = draft.trim();
    void actions.run(key, () => reply({ decision, ...(note ? { message: note } : {}) })).then((sent) => {
      if (sent) setDraft('');
    });
  };
  const icons = { approve: CheckmarkRegular, deny: DismissRegular, allow_for_job: CheckmarkCircleRegular };
  const button = (label: string, decision: Decision, prominent: boolean, title?: string) => (
    <button className={prominent ? 'prominent' : ''} disabled={locked} title={title} onClick={() => decide(decision)}>
      <Icon icon={icons[decision]} />
      {label}
    </button>
  );
  return (
    <div className="answer">
      {/* An approval's reason is the raw command it would run, so it stays verbatim, backticks included. */}
      <p className="headline selectable">{waiting.type === 'question' ? withCode(waiting.reason) : waiting.reason}</p>
      {waiting.type === 'question' ? (
        <>
          {/* Numbered choices, then a field for an answer of one's own, as Claude's question card. */}
          <ol className="choices" aria-label={t('Choices')}>
            <li><button className="job-row choice" aria-label={t('Yes')} disabled={locked} onClick={() => decide('approve')}>{t('Yes')}</button></li>
            <li><button className="job-row choice" aria-label={t('No')} disabled={locked} onClick={() => decide('deny')}>{t('No')}</button></li>
          </ol>
          {/* The whole row is the field: a press around it puts the caret in, and the send button keeps its own. */}
          <div className="choice-other" onClick={(event) => {
            if ((event.target as Element).closest('button, textarea')) return;
            event.currentTarget.querySelector('textarea')?.focus();
          }}>
            <Composer
              label={t('Your answer')}
              placeholder={t('Something else')}
              actionKey={key}
              once
              disabled={!live}
              draft={draft}
              setDraft={setDraft}
              onSend={(message) => reply({ message })}
            />
          </div>
          <ActionStatus actionKey={key} />
        </>
      ) : (
        <div className="answer-actions" data-approval>
          <ActionStatus actionKey={key} />
          {button(t('Deny'), 'deny', false)}
          {waiting.grant && button(t('Allow for This Job'), 'allow_for_job', false, t("Also allow this job's later requests for {grant}, without asking", { grant: waiting.grant }))}
          {button(t('Approve'), 'approve', true)}
        </div>
      )}
    </div>
  );
}

/** A request card's head, laid out as a mission card's: the agent's mark, the title, and a meta line. */
function NeedHead({ agent, title, project, meta, open, children }: { agent: string; title: string; project: string; meta: ReactNode[]; open: () => void; children?: ReactNode }) {
  return (
    <div className="need-head">
      <span className="mission-lead"><AgentMark agent={agent} size={20} /></span>
      <div className="need-heading">
        {/* The card opens from a click anywhere; this button is its keyboard stop. */}
        <button className="title need-title" data-opens-panel="" title={title} onClick={(event) => { event.stopPropagation(); open(); }}>
          {title}
        </button>
        <p className="mission-meta" title={project}>{meta.filter(Boolean).flatMap((part, index) => (index ? [' · ', part] : [part]))}</p>
      </div>
      {children}
    </div>
  );
}

/** Opens a card's details from a click anywhere on it but its controls, or the end of a text selection. */
const openFromCard = (open: () => void) => (event: MouseEvent) => {
  if (!getSelection()?.isCollapsed || (event.target as Element).closest('button, a, input, textarea, label, [role="menu"], .choice-other')) return;
  open();
};

export function NeedsYou({
  jobs,
  sessions,
  leads,
  pending,
  projectName,
  openJob,
  openSession,
  openLead,
}: {
  jobs: JobSummary[];
  sessions: ClaudeSession[];
  leads: AppLead[];
  pending: number;
  /** The project's name for the meta line, or none while one project is in view. */
  projectName: (path: string) => string | undefined;
  openJob: (id: string) => void;
  openSession: (id: string) => void;
  openLead: (id: string) => void;
}) {
  // Jobs and sessions together, the most recent request first. A session from a daemon that predates
  // `waitingSince` sorts by its last activity.
  const requests: ({ job: JobSummary; since: number } | { session: ClaudeSession; since: number } | { lead: AppLead; approval: LeadApproval; since: number })[] = [
    ...jobs.map((job) => ({ job, since: job.waiting?.since ?? job.activeAt })),
    ...sessions.map((session) => ({ session, since: session.waitingSince ?? session.activeAt })),
    ...leads.flatMap((lead) => lead.approvals.map((approval) => ({ lead, approval, since: approval.at }))),
  ].sort((a, b) => b.since - a.since);
  return (
    <>
      {pending === 0 ? (
        <EmptyState title={t('All caught up')} icon={CheckmarkCircleRegular} />
      ) : (
        !requests.length && <EmptyState title={t('No matching requests')} icon={SearchRegular} />
      )}
      {requests.length > 0 && (
        // Laid out as the overview's missions, so each card keeps its own height.
        <Columns>
          {requests.map((item, index) => {
            if ('job' in item) {
              const { job } = item;
              return (
                <article
                  className="card need"
                  key={`job:${job.id}`}
                  data-job={job.id}
                  data-flip={`need:${job.id}`}
                  data-opens-panel=""
                  style={{ '--i': index } as CSSProperties}
                  onClick={openFromCard(() => openJob(job.id))}
                >
                  <NeedHead
                    agent={job.agent}
                    title={job.title}
                    project={projectOf(job)}
                    meta={[NAMES[job.agent], projectName(projectOf(job)), job.waiting && <Elapsed key="age" start={job.waiting.since} />]}
                    open={() => openJob(job.id)}
                  />
                  <Answer job={job} />
                </article>
              );
            }
            if ('lead' in item) {
              const { lead, approval } = item;
              return (
                <article
                  className="card need"
                  key={`${lead.id}:${approval.id}`}
                  data-lead={lead.id}
                  data-flip={`need:${lead.id}:${approval.id}`}
                  data-opens-panel=""
                  style={{ '--i': index } as CSSProperties}
                  onClick={openFromCard(() => openLead(lead.id))}
                >
                  <NeedHead
                    agent={lead.host}
                    title={lead.title}
                    project={projectOf(lead)}
                    meta={[t('Led by {agent}', { agent: NAMES[lead.host] }), projectName(projectOf(lead)), <Elapsed key="age" start={approval.at} />]}
                    open={() => openLead(lead.id)}
                  />
                  <LeadAsk lead={lead} approval={approval} />
                </article>
              );
            }
            const { session } = item;
            const agent = sessionAgent(session);
            return (
              <article
                className="card need"
                key={`session:${session.id}`}
                data-session={session.id}
                data-flip={`need:session:${session.id}`}
                data-opens-panel=""
                style={{ '--i': index } as CSSProperties}
                onClick={openFromCard(() => openSession(session.id))}
              >
                <NeedHead
                  agent={agent}
                  title={session.title}
                  project={projectOf(session)}
                  meta={[NAMES[agent], projectName(projectOf(session)), session.waitingSince && <Elapsed key="age" start={session.waitingSince} />]}
                  open={() => openSession(session.id)}
                >
                  <OpenInAgent session={session} small />
                </NeedHead>
                <div className="answer">
                  <p className="headline selectable">{session.waitingFor ? withCode(session.waitingFor) : t('{agent} needs your input.', { agent: NAMES[agent] })}</p>
                  <ClaudeAsk session={session} />
                  {!sessionAppLink(session) && <p className="callout secondary"><Icon icon={ChatMultipleRegular} size={13} /> {t('Answer in {agent}.', { agent: NAMES[agent] })}</p>}
                </div>
              </article>
            );
          })}
        </Columns>
      )}
    </>
  );
}
