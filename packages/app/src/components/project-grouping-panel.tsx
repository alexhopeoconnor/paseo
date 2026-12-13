import { useCallback, useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type {
  ProjectGroupingMemberResult,
  ProjectGroupingResult,
} from "@getpaseo/client/project-grouping";
import { SettingsCard, SettingsRow } from "@/components/settings";
import { SettingsSection } from "@/components/settings/headings/settings-section";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { PressHighlight } from "@/components/ui/press-highlight";
import type {
  GroupingPanelCandidate,
  GroupingPanelIssue,
  GroupingPanelMember,
  ProjectGroupingPanelModel,
} from "@/projects/project-grouping-panel-model";
import type { PendingProjectGroupingOperation } from "@/stores/project-grouping-store";

export interface ProjectGroupingPanelProps {
  supported: boolean;
  loading: boolean;
  currentGroupId: string | null;
  canUnlink: boolean;
  model: ProjectGroupingPanelModel;
  pending: PendingProjectGroupingOperation | null;
  result: ProjectGroupingResult | null;
  busy: boolean;
  error: string | null;
  onLink: (candidates: readonly GroupingPanelCandidate[]) => void;
  onUnlink: (members: readonly GroupingPanelMember[]) => void;
  onRetry: () => void;
}

function memberKey(serverId: string, projectId: string): string {
  return `${serverId}:${projectId}`;
}

function projectMeta(project: {
  hostName: string;
  projectKind: string;
  projectRootPath: string;
}): string {
  return `${project.hostName} · ${project.projectKind} · ${project.projectRootPath}`;
}

function candidateReasonLabel(
  t: TFunction,
  reason: GroupingPanelCandidate["disabledReason"] | "host_selected" | undefined,
): string | null {
  switch (reason) {
    case "other_group":
      return t("settings.project.grouping.alreadyGrouped");
    case "host_member":
      return t("settings.project.grouping.hostAlreadyMember");
    case "host_selected":
      return t("settings.project.grouping.oneProjectPerHost");
    default:
      return null;
  }
}

function MemberRow({
  member,
  selected,
  busy,
  onToggle,
}: {
  member: GroupingPanelMember;
  selected: boolean;
  busy: boolean;
  onToggle: (member: GroupingPanelMember) => void;
}) {
  const { t } = useTranslation();
  const accessibilityState = useMemo(
    () => ({ checked: selected, disabled: busy }),
    [busy, selected],
  );
  const handlePress = useCallback(() => onToggle(member), [member, onToggle]);
  const selectedAccessory = useMemo(
    () =>
      selected ? (
        <Text style={styles.selected}>{t("settings.project.grouping.selected")}</Text>
      ) : undefined,
    [selected, t],
  );
  return (
    <PressHighlight
      accessibilityRole="checkbox"
      accessibilityState={accessibilityState}
      disabled={busy}
      onPress={handlePress}
      style={styles.pressRow}
      highlightStyle={styles.pressHighlight}
      testID={`project-grouping-member-${member.key}`}
    >
      <SettingsRow
        label={member.projectName}
        labelAccessory={selectedAccessory}
        hint={projectMeta(member)}
      />
    </PressHighlight>
  );
}

function CandidateRow({
  candidate,
  selected,
  hostTaken,
  busy,
  onToggle,
}: {
  candidate: GroupingPanelCandidate;
  selected: boolean;
  hostTaken: boolean;
  busy: boolean;
  onToggle: (candidate: GroupingPanelCandidate) => void;
}) {
  const { t } = useTranslation();
  const reason = hostTaken ? "host_selected" : candidate.disabledReason;
  const disabled = Boolean(reason) || busy;
  const accessibilityState = useMemo(() => ({ checked: selected, disabled }), [disabled, selected]);
  const handlePress = useCallback(() => onToggle(candidate), [candidate, onToggle]);
  const reasonLabel = candidateReasonLabel(t, reason);
  const meta = projectMeta(candidate);
  const hint = reasonLabel ? `${meta} · ${reasonLabel}` : meta;
  const selectedAccessory = useMemo(
    () =>
      selected ? (
        <Text style={styles.selected}>{t("settings.project.grouping.selected")}</Text>
      ) : undefined,
    [selected, t],
  );
  return (
    <PressHighlight
      accessibilityRole="checkbox"
      accessibilityState={accessibilityState}
      disabled={disabled}
      onPress={handlePress}
      style={styles.pressRow}
      highlightStyle={styles.pressHighlight}
      testID={`project-grouping-candidate-${candidate.key}`}
    >
      <SettingsRow label={candidate.projectName} labelAccessory={selectedAccessory} hint={hint} />
    </PressHighlight>
  );
}

function IssueRow({ issue }: { issue: GroupingPanelIssue }) {
  const { t } = useTranslation();
  const status = t(`settings.project.grouping.status.${issue.status}`);
  return (
    <SettingsRow
      label={issue.hostName}
      hint={issue.detail ? `${status} — ${issue.detail}` : status}
      testID={`project-grouping-host-${issue.serverId}`}
    />
  );
}

function GroupingHeaderRow({
  currentGroupId,
  memberCount,
  canUnlink,
  busy,
  selectedMemberCount,
  onUnlink,
}: {
  currentGroupId: string | null;
  memberCount: number;
  canUnlink: boolean;
  busy: boolean;
  selectedMemberCount: number;
  onUnlink: () => void;
}) {
  const { t } = useTranslation();
  const label = currentGroupId
    ? t("settings.project.grouping.groupedLabel")
    : t("settings.project.grouping.automaticLabel");
  const hint = currentGroupId
    ? t("settings.project.grouping.groupedHint", { count: memberCount })
    : t("settings.project.grouping.automaticHint");
  const allSelected = memberCount > 0 && selectedMemberCount === memberCount;
  const unlinkLabel = allSelected
    ? t("settings.project.grouping.unlink")
    : t("settings.project.grouping.unlinkSelected");
  return (
    <SettingsRow label={label} hint={hint}>
      {canUnlink && memberCount > 0 ? (
        <Button
          variant="outline"
          onPress={onUnlink}
          loading={busy}
          disabled={busy || selectedMemberCount === 0}
          testID="project-grouping-unlink"
        >
          {unlinkLabel}
        </Button>
      ) : null}
    </SettingsRow>
  );
}

function CandidateHeader({
  candidateCount,
  selectedCandidateCount,
  busy,
  loading,
  currentGroupId,
  onLink,
}: {
  candidateCount: number;
  selectedCandidateCount: number;
  busy: boolean;
  loading: boolean;
  currentGroupId: string | null;
  onLink: () => void;
}) {
  const { t } = useTranslation();
  if (loading) return null;
  if (candidateCount === 0) {
    return <SettingsRow hint={t("settings.project.grouping.noCandidates")} />;
  }
  const linkLabel = currentGroupId
    ? t("settings.project.grouping.addSelected")
    : t("settings.project.grouping.linkSelected");
  return (
    <SettingsRow
      label={t("settings.project.grouping.addHost")}
      hint={t("settings.project.grouping.addHostHint")}
    >
      <Button
        onPress={onLink}
        loading={busy}
        disabled={busy || selectedCandidateCount === 0}
        testID="project-grouping-link"
      >
        {linkLabel}
      </Button>
    </SettingsRow>
  );
}

function PendingRow({ busy, onRetry }: { busy: boolean; onRetry: () => void }) {
  const { t } = useTranslation();
  return (
    <SettingsRow
      hint={t("settings.project.grouping.pendingHint")}
      testID="project-grouping-pending"
    >
      <Button
        variant="outline"
        onPress={onRetry}
        loading={busy}
        disabled={busy}
        testID="project-grouping-retry"
      >
        {t("settings.project.grouping.retry")}
      </Button>
    </SettingsRow>
  );
}

function ResultRows({ results }: { results: readonly ProjectGroupingMemberResult[] }) {
  const { t } = useTranslation();
  return (
    <View style={styles.results} testID="project-grouping-results">
      {results.map((entry) => (
        <Text key={memberKey(entry.serverId, entry.projectId)} style={styles.result}>
          {entry.serverId}/{entry.projectId}:{" "}
          {t(`settings.project.grouping.status.${entry.status}`)}
          {entry.detail ? ` — ${entry.detail}` : ""}
        </Text>
      ))}
    </View>
  );
}

export function ProjectGroupingPanel({
  supported,
  loading,
  currentGroupId,
  canUnlink,
  model,
  pending,
  result,
  busy,
  error,
  onLink,
  onUnlink,
  onRetry,
}: ProjectGroupingPanelProps) {
  const { t } = useTranslation();
  const [selectedCandidates, setSelectedCandidates] = useState<ReadonlySet<string>>(new Set());
  const [selectedMembers, setSelectedMembers] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    const available = new Set(
      model.candidates.filter((candidate) => !candidate.disabledReason).map((c) => c.key),
    );
    setSelectedCandidates((current) => {
      const next = new Set([...current].filter((key) => available.has(key)));
      return next.size === current.size ? current : next;
    });
  }, [model.candidates]);

  useEffect(() => {
    const available = new Set(model.members.map((member) => member.key));
    setSelectedMembers((current) => {
      const next = new Set([...current].filter((key) => available.has(key)));
      return next.size === current.size ? current : next;
    });
  }, [model.members]);

  const selectedCandidateRows = useMemo(
    () => model.candidates.filter((candidate) => selectedCandidates.has(candidate.key)),
    [model.candidates, selectedCandidates],
  );
  const selectedMemberRows = useMemo(
    () => model.members.filter((member) => selectedMembers.has(member.key)),
    [model.members, selectedMembers],
  );
  const selectedCandidateHosts = useMemo(
    () => new Set(selectedCandidateRows.map((candidate) => candidate.serverId)),
    [selectedCandidateRows],
  );

  const toggleCandidate = useCallback((candidate: GroupingPanelCandidate) => {
    setSelectedCandidates((current) => {
      const next = new Set(current);
      if (next.has(candidate.key)) next.delete(candidate.key);
      else next.add(candidate.key);
      return next;
    });
  }, []);

  const toggleMember = useCallback((member: GroupingPanelMember) => {
    setSelectedMembers((current) => {
      const next = new Set(current);
      if (next.has(member.key)) next.delete(member.key);
      else next.add(member.key);
      return next;
    });
  }, []);

  const handleUnlink = useCallback(
    () => onUnlink(selectedMemberRows),
    [onUnlink, selectedMemberRows],
  );
  const handleLink = useCallback(
    () => onLink(selectedCandidateRows),
    [onLink, selectedCandidateRows],
  );

  if (!supported) {
    return (
      <SettingsSection
        title={t("settings.project.grouping.title")}
        testID="project-grouping-section"
      >
        <SettingsCard>
          <SettingsRow hint={t("settings.project.grouping.unsupported")} />
          {pending ? <PendingRow busy={busy} onRetry={onRetry} /> : null}
        </SettingsCard>
      </SettingsSection>
    );
  }

  const resultRows = pending ? pending.results : (result?.results ?? []);
  return (
    <SettingsSection title={t("settings.project.grouping.title")} testID="project-grouping-section">
      <SettingsCard>
        <GroupingHeaderRow
          currentGroupId={currentGroupId}
          memberCount={model.members.length}
          canUnlink={canUnlink}
          busy={busy}
          selectedMemberCount={selectedMemberRows.length}
          onUnlink={handleUnlink}
        />

        {loading ? (
          <SettingsRow
            hint={t("settings.project.grouping.status.loading")}
            testID="project-grouping-loading"
          />
        ) : null}

        {model.members.map((member) => (
          <MemberRow
            key={member.key}
            member={member}
            selected={selectedMembers.has(member.key)}
            busy={busy}
            onToggle={toggleMember}
          />
        ))}

        {model.issues.map((issue) => (
          <IssueRow key={issue.key} issue={issue} />
        ))}

        <CandidateHeader
          candidateCount={model.candidates.length}
          selectedCandidateCount={selectedCandidateRows.length}
          busy={busy}
          loading={loading}
          currentGroupId={currentGroupId}
          onLink={handleLink}
        />

        {!loading
          ? model.candidates.map((candidate) => (
              <CandidateRow
                key={candidate.key}
                candidate={candidate}
                selected={selectedCandidates.has(candidate.key)}
                hostTaken={
                  selectedCandidateHosts.has(candidate.serverId) &&
                  !selectedCandidates.has(candidate.key)
                }
                busy={busy}
                onToggle={toggleCandidate}
              />
            ))
          : null}

        {pending ? <PendingRow busy={busy} onRetry={onRetry} /> : null}

        {error ? (
          <Alert variant="error" description={error} testID="project-grouping-error" />
        ) : null}

        {resultRows.length > 0 ? <ResultRows results={resultRows} /> : null}
      </SettingsCard>
    </SettingsSection>
  );
}

const styles = StyleSheet.create((theme) => ({
  pressRow: {
    width: "100%",
  },
  pressHighlight: {
    backgroundColor: theme.colors.surface1,
  },
  selected: {
    color: theme.colors.accent,
    fontFamily: theme.fontFamily.ui,
    fontSize: theme.fontSize.sm,
  },
  results: {
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[4],
    paddingBottom: theme.spacing[4],
  },
  result: {
    color: theme.colors.foregroundMuted,
    fontFamily: theme.fontFamily.ui,
    fontSize: theme.fontSize.sm,
  },
}));
