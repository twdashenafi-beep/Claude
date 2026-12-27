import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import PaperSheet, { Section, Line, TaskLines, groupStyles } from './PaperSheet';
import Store from '../services/store';
import { AI_SUMMARY_KEY, apiUrl, fetchSummary, forget } from '../services/aiSummary';
import { brief, headline, finishedNote } from '../services/briefing';
import { byPerson, waitedFor } from '../services/reckoning';
import { chaseLabel } from '../services/chase';
import { COLORS, SANS, SERIF, typeSize } from '../utils/theme';
import { whenPreview, dueMoment } from '../services/due';
import { clockOf, dayLoad, loadLine } from '../services/agenda';
import { tasksFor, meetingNote } from '../services/meetings';

// The day, briefed.
//
// This page used to be a different app: an iOS-blue card, a percentage bar, a
// ring of statistics, and a rotating line of encouragement — "Small progress is
// still progress." Everything else in DayFlow is paper, a serif heading and a
// red pen, and has no opinion about how you feel. Worse than the mismatch, for
// anybody running a real week, was the tone: a person reading this at seven in
// the morning does not need to be told they have got this.
//
// So it now asks the morning's four questions in the same shape the Friday page
// asks the week's, and then stops. What is late, what today holds, who is
// holding something of yours, and what arrives tomorrow.

// The summary is the one part of this page that leaves the device, so it is
// its own small machine: off until switched on, asked for only while the sheet
// is open, and incapable of stopping the rest of the briefing from rendering.
function useSummary(visible, sum, at) {
  const [on, setOn] = useState(false);
  const [state, setState] = useState({ status: 'idle' });

  useEffect(() => {
    let alive = true;
    Store.getItem(AI_SUMMARY_KEY)
      .then(value => { if (alive) setOn(value === 'on'); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  // The writes stay out of the state updater, which React is free to call
  // twice.
  const toggle = useCallback(() => {
    const next = !on;
    setOn(next);
    // Switching it off should also drop what was already fetched, so the
    // paragraph goes away rather than lingering from the cache.
    if (!next) { forget(); setState({ status: 'idle' }); }
    Store.setItem(AI_SUMMARY_KEY, next ? 'on' : 'off').catch(() => {});
  }, [on]);

  useEffect(() => {
    if (!visible || !on || !sum) return undefined;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let alive = true;
    setState({ status: 'asking' });
    fetchSummary(sum, { signal: controller?.signal, at }).then(result => {
      if (!alive) return;
      setState(result.text ? { status: 'done', text: result.text } : { status: 'failed', error: result.error });
    });
    return () => { alive = false; controller?.abort(); };
  }, [visible, on, sum, at]);

  return { on, toggle, state, configured: !!apiUrl() };
}

export default function DailyBriefing({
  visible, onClose, tasks = [], archived = [], diary = null, now,
}) {
  const at = useMemo(() => (now ? new Date(now) : new Date()), [visible, now]);
  const sum = useMemo(
    () => (visible ? brief(tasks, archived, at) : null),
    [visible, tasks, archived, at],
  );
  const groups = useMemo(() => (sum ? byPerson(sum.waiting) : []), [sum]);
  // The hours already spoken for, when there is a calendar to read them from.
  const load = useMemo(
    () => (visible && diary ? dayLoad(tasks, diary.events, at) : null),
    [visible, diary, tasks, at],
  );

  const summary = useSummary(visible, sum, at);

  if (!sum) return null;

  // The hour, where there is one. A morning is read down the clock, and a task
  // with no time on it should not be given a fake one.
  const hourOf = task => {
    const moment = dueMoment(task);
    return moment && moment.timed ? task.dueTime : '';
  };
  const wasDue = task => {
    const moment = dueMoment(task);
    return moment ? `was due ${whenPreview(moment.at.toISOString(), task.dueTime, at)}` : '';
  };

  return (
    <PaperSheet
      visible={visible}
      onClose={onClose}
      title="Today"
      closeLabel="Close the briefing"
      headline={headline(sum)}
      note={finishedNote(sum)}
      marker="briefsheet"
    >
      {/* The only part of this page that is not worked out on this device, and
          the switch that says so. Above the lists because a sentence about the
          shape of the morning is read before the morning itself.
          Shown at all only where a server has been configured: on a phone from
          TestFlight there is no API server and never will be, and a paragraph
          naming an environment variable at the top of every morning is not
          something to make somebody read. */}
      {summary.configured ? (
      <View style={ai.box}>
        <View style={ai.row}>
          <Text style={ai.title}>Summarise my day</Text>
          <TouchableOpacity
            onPress={summary.toggle}
            style={ai.toggleHit}
            accessibilityRole="switch"
            aria-checked={summary.on}
            accessibilityLabel="Summarise my day"
          >
            <Text style={[ai.toggle, summary.on && ai.toggleOn]}>{summary.on ? 'ON' : 'OFF'}</Text>
          </TouchableOpacity>
        </View>

        {summary.on ? (
          <>
            {summary.state.status === 'asking' ? <Text style={ai.waiting}>Reading the day…</Text> : null}
            {summary.state.status === 'done' ? <Text style={ai.text}>{summary.state.text}</Text> : null}
            {summary.state.status === 'failed' ? <Text style={ai.meta}>{summary.state.error}</Text> : null}
          </>
        ) : (
          <Text style={ai.notes}>
            When on, the titles on this page are sent to your DayFlow API
            server, which asks Claude for a sentence or two about the shape of
            the day. It is the only thing in DayFlow that sends task titles off
            this device in readable form. Off by default.
          </Text>
        )}
      </View>
      ) : null}

      {/* What the day already contains, before any of the below is possible.
          A list of fifteen things on a day with two free hours is not a plan,
          and this is the only section that can say so. */}
      {load ? (
        <Section
          title="Diary"
          count={load.events.length}
          empty="Nothing in the calendar today."
        >
          {load.allDay.map(event => (
            <Line key={event.id} title={event.title} note="all day" />
          ))}
          {/* The thing this page exists for. A meeting is not just an hour
              gone; it is an hour you are supposed to walk into with something,
              and what that something is has lived in somebody's head until
              now. Listed under the meeting, in the order they were written,
              with the finished ones marked rather than hidden — "done" is part
              of the answer to "am I ready". */}
          {load.events.filter(e => !e.allDay).map(event => {
            const bring = tasksFor(tasks, event);
            return (
              <View key={event.id}>
                <Line
                  title={event.title}
                  note={[`${clockOf(event.start)}–${clockOf(event.end)}`, meetingNote(bring)]
                    .filter(Boolean).join('  ·  ')}
                />
                {bring.map(item => (
                  <Text
                    key={item.id}
                    style={[groupStyles.bring, item.completed && groupStyles.brought]}
                  >
                    {`${item.completed ? '✓' : '·'}  ${item.title}`}
                  </Text>
                ))}
              </View>
            );
          })}
          {load.events.length ? (
            <Text style={groupStyles.person}>
              {`${loadLine(load)}${load.next ? `  ·  next at ${clockOf(load.next.start)}` : ''}`}
            </Text>
          ) : null}
        </Section>
      ) : null}

      {/* First, because it is the only section that is about a decision you
          have already got wrong once. */}
      <Section title="Late" count={sum.late.length} empty="Nothing carried over.">
        <TaskLines tasks={sum.late} noteOf={wasDue} />
      </Section>

      <Section title="Today" count={sum.today.length} empty="Nothing on today's page.">
        <TaskLines tasks={sum.today} noteOf={hourOf} />
      </Section>

      {/* So that nothing arrives as a surprise, and while there is still an
          evening in which to move it. */}
      <Section title="Tomorrow" count={sum.tomorrow.length} empty="Nothing dated tomorrow.">
        <TaskLines tasks={sum.tomorrow} noteOf={hourOf} />
      </Section>

      {/* Last, because it reads in date order and what somebody else owes you
          is rarely today's deadline. It holds what is due by tomorrow and what
          nobody put a date on at all — a promise a month out is not something
          to act on this morning, and the Friday page still shows every one of
          them. */}
      <Section
        title="Waiting on"
        count={sum.waiting.length}
        empty="Nothing owed to you is due yet."
      >
        {groups.map(group => (
          <View key={group.person.toLowerCase()} style={groupStyles.group}>
            <Text style={groupStyles.person}>{group.person}</Text>
            {group.tasks.map(task => (
              <Line
                key={task.id}
                title={task.title}
                note={[waitedFor(task, at), chaseLabel(task)].filter(Boolean).join('  ·  ')}
              />
            ))}
          </View>
        ))}
      </Section>
    </PaperSheet>
  );
}

const ai = StyleSheet.create({
  box: { marginBottom: 18, paddingBottom: 14, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: COLORS.rule },
  row: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 },
  title: { fontFamily: SANS, fontSize: typeSize(13), fontWeight: '600', color: COLORS.ink, flexShrink: 1 },
  // At least 24x24, which the accessibility audit enforces: hitSlop would not
  // do, because it does not change the box the audit measures.
  toggleHit: { paddingVertical: 6, paddingLeft: 12 },
  toggle: { fontFamily: SANS, fontSize: typeSize(11), fontWeight: '700', letterSpacing: 1.2, color: COLORS.inkFaint },
  toggleOn: { color: COLORS.accent },
  text: { fontFamily: SERIF, fontSize: typeSize(15), lineHeight: typeSize(22), color: COLORS.ink, marginTop: 8 },
  notes: { fontFamily: SERIF, fontSize: typeSize(13), lineHeight: typeSize(19), color: COLORS.inkSoft, marginTop: 6 },
  waiting: { fontFamily: SERIF, fontSize: typeSize(13), fontStyle: 'italic', color: COLORS.inkFaint, marginTop: 8 },
  meta: { fontFamily: SERIF, fontSize: typeSize(12.5), fontStyle: 'italic', color: COLORS.inkFaint, marginTop: 8 },
});
