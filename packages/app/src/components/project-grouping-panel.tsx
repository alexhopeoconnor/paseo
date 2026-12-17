import { useCallback, useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { FormTextInput } from "@/components/ui/form-field";
import Square from "lucide-react-native/icons/square";
import SquareCheck from "lucide-react-native/icons/square-check-big";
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
  onNewWorkspace?: (member: GroupingPanelMember) => void;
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

function SelectionMark({ selected }: { selected: boolean }) {
  const Icon = selected ? SquareCheck : Square;
  return <Icon size={18} style={styles.check} />;
}

function MemberRow({
  member,
  onNewWorkspace,
  selected,
  busy,
  onToggle,
}: {
  member: GroupingPanelMember;
  onNewWorkspace?: (member: GroupingPanelMember) => void;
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
  const handleNew = useCallback(() => onNewWorkspace?.(member), [onNewWorkspace, member]);
  const count = member.workspaceCount;
  const countLabel =
    typeof count === "number"
      ? t("sidebar.project.confirmations.workspaceCount", { count })
      : t(
          count === "loading"
            ? "settings.project.grouping.status.loading"
            : "settings.project.grouping.status.unavailable",
        );
  return (
    <View style={styles.member}>
      <PressHighlight
        role="checkbox"
        aria-checked={selected}
        accessibilityState={accessibilityState}
        disabled={busy}
        onPress={handlePress}
        style={styles.memberPressRow}
        highlightStyle={styles.pressHighlight}
        testID={`project-grouping-member-${member.key}`}
      >
        <SelectionMark selected={selected} />
        <View style={styles.rowBody}>
          <SettingsRow
            label={member.hostName + " · " + member.projectName}
            labelAccessory={selectedAccessory}
            hint={countLabel + " · " + member.projectRootPath}
          />
        </View>
      </PressHighlight>
      {onNewWorkspace && typeof count === "number" && member.projectRootPath ? (
        <Button
          variant="outline"
          disabled={busy}
          onPress={handleNew}
          testID={`project-grouping-workspace-${member.key}`}
        >
          {t("settings.project.grouping.newOn", { host: member.hostName })}
        </Button>
      ) : null}
    </View>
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
      role="checkbox"
      aria-checked={selected}
      accessibilityState={accessibilityState}
      disabled={disabled}
      onPress={handlePress}
      style={styles.pressRow}
      highlightStyle={styles.pressHighlight}
      testID={`project-grouping-candidate-${candidate.key}`}
    >
      <SelectionMark selected={selected} />
      <View style={styles.rowBody}>
        <SettingsRow
          label={candidate.projectName}
          labelAccessory={selectedAccessory}
          hint={
            candidate.suggested && !reasonLabel
              ? t("settings.project.grouping.suggested") + " · " + hint
              : hint
          }
        />
      </View>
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
          {unlinkLabel} ({selectedMemberCount})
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
        {linkLabel} ({selectedCandidateCount})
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
  onNewWorkspace,
}: ProjectGroupingPanelProps) {
  const { t } = useTranslation();
  const [search, setSearch] = useState("");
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

  const term = search.trim().toLowerCase();
  // Keep selected rows visible even if the search changes before confirmation.
  const visible = model.candidates.filter(
    (row) =>
      selectedCandidates.has(row.key) ||
      projectMeta(row).toLowerCase().includes(term) ||
      row.projectName.toLowerCase().includes(term),
  );
  const locked = busy || pending !== null || loading;
  const resultRows = pending ? pending.results : (result?.results ?? []);
  return (
    <SettingsSection title={t("settings.project.grouping.title")} testID="project-grouping-section">
      <SettingsCard>
        <SettingsRow hint={t("settings.project.grouping.immediate")} />
        <GroupingHeaderRow
          currentGroupId={currentGroupId}
          memberCount={model.members.length}
          canUnlink={canUnlink}
          busy={locked}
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
            onNewWorkspace={onNewWorkspace}
            selected={selectedMembers.has(member.key)}
            busy={locked}
            onToggle={toggleMember}
          />
        ))}

        {model.issues.map((issue) => (
          <IssueRow key={issue.key} issue={issue} />
        ))}

        <CandidateHeader
          candidateCount={model.candidates.length}
          selectedCandidateCount={selectedCandidateRows.length}
          busy={locked}
          loading={loading}
          currentGroupId={currentGroupId}
          onLink={handleLink}
        />

        {!loading && model.candidates.length > 0 ? (
          <View style={styles.search}>
            <FormTextInput
              accessibilityLabel={t("settings.project.grouping.search")}
              placeholder={t("settings.project.grouping.search")}
              initialValue={search}
              autoCapitalize="none"
              onChangeText={setSearch}
              testID="project-grouping-search"
            />
          </View>
        ) : null}
        {!loading && model.candidates.length > 0 && visible.length === 0 ? (
          <SettingsRow hint={t("settings.project.grouping.noMatches")} />
        ) : null}
        {!loading
          ? visible.map((candidate) => (
              <CandidateRow
                key={candidate.key}
                candidate={candidate}
                selected={selectedCandidates.has(candidate.key)}
                hostTaken={
                  selectedCandidateHosts.has(candidate.serverId) &&
                  !selectedCandidates.has(candidate.key)
                }
                busy={locked}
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
  member: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    paddingRight: theme.spacing[3],
    paddingVertical: theme.spacing[1],
  },
  rowBody: { flex: 1, minWidth: 0 },
  check: { color: theme.colors.accent, marginLeft: theme.spacing[3] },
  search: { margin: theme.spacing[3] },
  pressRow: { flexDirection: "row", alignItems: "center" },
  memberPressRow: {
    flexDirection: "row",
    alignItems: "center",
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 280,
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
