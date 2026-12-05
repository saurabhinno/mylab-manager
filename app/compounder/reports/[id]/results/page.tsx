"use client";

import React, { useCallback, useEffect, useState, useRef } from "react";
import type { DragEvent, KeyboardEvent as ReactKeyboardEvent } from "react";
import { useParams, useRouter } from "next/navigation";
import {
  Box, Typography, Card, CardContent, TextField, Button, Alert,
  Table, TableBody, TableCell, TableHead, TableRow, TableContainer,
  Chip, CircularProgress, IconButton, Tooltip,
} from "@mui/material";
import {
  SaveOutlined, ArrowBackOutlined, CheckCircleOutlined,
  PaymentOutlined, DeleteOutlined, CloseOutlined, DragIndicatorOutlined,
  DeleteSweepOutlined,
} from "@mui/icons-material";
import Sidebar from "@/components/Sidebar";
import { useDragReorder } from "@/components/useDragReorder";
import { useReportItemOrder } from "@/components/useReportItemOrder";
import { blankReportItemIds } from "@/lib/blankReportItems";
import { apiRequest } from "@/lib/api";
import { applyGroupReorder } from "@/lib/reorder";
import { useUser } from "@/lib/useUser";
import { reportDisplayNumber } from "@/lib/reportNumber";

interface ReportItemData {
  id: number;
  test_name: string;
  sample_type: string | null;
  result_value: string;
  result_type: string;
  unit: string | null;
  normal_min: number | null;
  normal_max: number | null;
  panel_name: string | null;
}

function resultStatus(
  item: ReportItemData,
  value: string
): "normal" | "high" | "low" | "none" {
  if (!value || item.normal_min == null || item.normal_max == null) return "none";
  const val = parseFloat(value);
  if (isNaN(val)) return "none";
  if (val < item.normal_min) return "low";
  if (val > item.normal_max) return "high";
  return "normal";
}

const ResultInputRow = React.memo(function ResultInputRow({
  item,
  value,
  onChange,
  onKeyDown,
  onRemove,
  inputRef,
  canDrag,
  dragging,
  dropTarget,
  rowDrag,
  grip,
}: {
  item: ReportItemData;
  value: string;
  onChange: (id: number, value: string) => void;
  onKeyDown: (e: React.KeyboardEvent, id: number) => void;
  onRemove: (item: ReportItemData) => void;
  inputRef: (id: number, el: HTMLInputElement | null) => void;
  canDrag: boolean;
  dragging: boolean;
  dropTarget: boolean;
  rowDrag: {
    onDragOver: (event: DragEvent) => void;
    onDrop: (event: DragEvent) => void;
  } | null;
  grip: {
    draggable: true;
    tabIndex: number;
    role: "button";
    "aria-label": string;
    onDragStart: (event: DragEvent) => void;
    onDragEnd: () => void;
    onKeyDown: (event: ReactKeyboardEvent) => void;
  } | null;
}) {
  const status = resultStatus(item, value);
  const isAbnormal = status === "high" || status === "low";
  return (
    <TableRow
      data-drag-row
      {...(rowDrag ?? {})}
      sx={{
        bgcolor: dropTarget ? "#e8f2fb" : isAbnormal ? "#fef2f2" : "transparent",
        opacity: dragging ? 0.55 : 1,
      }}
    >
      {canDrag && grip && (
        <TableCell sx={{ width: 36, px: 0.5 }}>
          <Box
            component="span"
            title="Drag to reorder"
            {...grip}
            sx={{
              display: "inline-flex",
              alignItems: "center",
              cursor: "grab",
              color: "text.disabled",
              p: 0.5,
              borderRadius: 1,
              "&:active": { cursor: "grabbing" },
              "&:focus-visible": { outline: "2px solid #0f4c81" },
            }}
          >
            <DragIndicatorOutlined fontSize="small" />
          </Box>
        </TableCell>
      )}
      <TableCell sx={{ fontWeight: 500, fontSize: 13 }}>{item.test_name}</TableCell>
      <TableCell sx={{ fontSize: 12, color: "text.secondary", whiteSpace: "nowrap" }}>
        {[
          item.normal_min != null && item.normal_max != null
            ? `${item.normal_min} – ${item.normal_max}`
            : "",
          item.unit || "",
        ]
          .filter(Boolean)
          .join(" ") || "—"}
      </TableCell>
      <TableCell>
        <TextField
          size="small"
          inputRef={(el) => inputRef(item.id, el)}
          value={value}
          onChange={(e) => onChange(item.id, e.target.value)}
          onKeyDown={(e) => onKeyDown(e, item.id)}
          placeholder="Enter value"
          sx={{ width: 130 }}
        />
      </TableCell>
      <TableCell align="center">
        {status === "normal" && (
          <Chip label="Normal" size="small" color="success" sx={{ fontSize: 10, height: 20 }} />
        )}
        {status === "high" && (
          <Chip label="High ↑" size="small" color="error" sx={{ fontSize: 10, height: 20 }} />
        )}
        {status === "low" && (
          <Chip label="Low ↓" size="small" color="warning" sx={{ fontSize: 10, height: 20 }} />
        )}
      </TableCell>
      <TableCell align="center">
        <Tooltip title="Remove from report">
          <IconButton
            size="small"
            color="error"
            onClick={() => onRemove(item)}
            aria-label={`Remove ${item.test_name}`}
          >
            <CloseOutlined fontSize="small" />
          </IconButton>
        </Tooltip>
      </TableCell>
    </TableRow>
  );
});

function ResultGroupCard({
  group,
  results,
  onChange,
  onKeyDown,
  onRemove,
  onReorder,
  inputRef,
}: {
  group: { panelName: string | null; items: ReportItemData[] };
  results: Record<number, string>;
  onChange: (id: number, value: string) => void;
  onKeyDown: (e: React.KeyboardEvent, id: number) => void;
  onRemove: (item: ReportItemData) => void;
  onReorder: (group: ReportItemData[], next: ReportItemData[]) => void;
  inputRef: (id: number, el: HTMLInputElement | null) => void;
}) {
  const drag = useDragReorder(group.items, (next) => onReorder(group.items, next));
  const canDrag = group.items.length > 1;

  return (
    <Card sx={{ mb: 2, borderRadius: 2 }}>
      {group.panelName && (
        <CardContent sx={{ pb: 0, bgcolor: "#f0f7ff", borderBottom: "1px solid #e2e8f0" }}>
          <Typography variant="subtitle1" sx={{ fontWeight: 700, color: "#0f4c81" }}>
            {group.panelName}
          </Typography>
          <Typography variant="caption" color="text.secondary">
            {group.items.length} parameters{canDrag ? " · drag to reorder" : ""}
          </Typography>
        </CardContent>
      )}
      <TableContainer>
        <Table size="small">
          <TableHead>
            <TableRow sx={{ "& th": { fontWeight: 600, fontSize: 12, color: "text.secondary", bgcolor: "#f8fafc" } }}>
              {canDrag && <TableCell width={36} />}
              <TableCell>Test Parameter</TableCell>
              <TableCell>Reference Range</TableCell>
              <TableCell>Result</TableCell>
              <TableCell align="center">Status</TableCell>
              <TableCell align="center" width={48} />
            </TableRow>
          </TableHead>
          <TableBody>
            {group.items.map((item, index) => (
              <ResultInputRow
                key={item.id}
                item={item}
                value={results[item.id] || ""}
                onChange={onChange}
                onKeyDown={onKeyDown}
                onRemove={onRemove}
                inputRef={inputRef}
                canDrag={canDrag}
                dragging={drag.dragIndex === index}
                dropTarget={
                  drag.overIndex === index && drag.dragIndex != null && drag.dragIndex !== index
                }
                rowDrag={canDrag ? drag.rowProps(index) : null}
                grip={canDrag ? drag.handleProps(index) : null}
              />
            ))}
          </TableBody>
        </Table>
      </TableContainer>
    </Card>
  );
}

interface ReportData {
  id: number;
  daily_number?: number | null;
  patient_name: string;
  patient_age: number;
  patient_gender: string | null;
  date: string;
  status: string;
  payment_status: string;
  compounder_id: number;
  reportItems: ReportItemData[];
}

export default function EnterResultsPage() {
  const params = useParams();
  const router = useRouter();
  const { user: me } = useUser();
  const [report, setReport] = useState<ReportData | null>(null);
  const [results, setResults] = useState<Record<number, string>>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [alert, setAlert] = useState<{ type: "success" | "error"; msg: string } | null>(null);
  const inputRefs = useRef<Record<number, HTMLInputElement | null>>({});

  const canDelete = !!me && (me.role === "doctor" || (report != null && report.compounder_id === me.id));

  useEffect(() => {
    if (params.id) {
      apiRequest(`/api/reports/${params.id}`)
        .then((r) => r.json())
        .then((d) => {
          if (!d.error) {
            setReport(d);
            const initial: Record<number, string> = {};
            d.reportItems?.forEach((item: ReportItemData) => { initial[item.id] = item.result_value || ""; });
            setResults(initial);
          }
          setLoading(false);
        })
        .catch(() => setLoading(false));
    }
  }, [params.id]);

  // Group items by panel_name
  function getGroupedItems(): { panelName: string | null; items: ReportItemData[] }[] {
    if (!report?.reportItems) return [];
    const groups: { panelName: string | null; items: ReportItemData[] }[] = [];
    const seen = new Set<string>();

    for (const item of report.reportItems) {
      if (item.panel_name) {
        if (!seen.has(item.panel_name)) {
          seen.add(item.panel_name);
          groups.push({
            panelName: item.panel_name,
            items: report.reportItems.filter((i) => i.panel_name === item.panel_name),
          });
        }
      } else {
        groups.push({ panelName: null, items: [item] });
      }
    }
    return groups;
  }

  const reportOrderError = useCallback((msg: string) => {
    setAlert({ type: "error", msg });
    setTimeout(() => setAlert(null), 4000);
  }, []);
  const persistItemOrder = useReportItemOrder(report, setReport, reportOrderError);

  const reorderGroup = useCallback(
    (group: ReportItemData[], nextGroup: ReportItemData[]) => {
      if (!report) return;
      const nextItems = applyGroupReorder(report.reportItems, group, nextGroup);
      void persistItemOrder(nextItems);
    },
    [persistItemOrder, report]
  );

  const handleResultChange = useCallback((id: number, value: string) => {
    setResults((prev) => ({ ...prev, [id]: value }));
  }, []);

  const setInputRef = useCallback((id: number, el: HTMLInputElement | null) => {
    inputRefs.current[id] = el;
  }, []);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent, itemId: number) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      const allItems = report?.reportItems || [];
      const idx = allItems.findIndex((i) => i.id === itemId);
      if (idx >= 0 && idx < allItems.length - 1) {
        inputRefs.current[allItems[idx + 1].id]?.focus();
      }
    },
    [report?.reportItems]
  );

  async function togglePayment() {
    if (!report) return;
    const next = report.payment_status === "paid" ? "unpaid" : "paid";
    const res = await apiRequest(`/api/reports/${report.id}/payment`, {
      method: "PUT",
      body: JSON.stringify({ payment_status: next }),
    });
    if (res.ok) {
      setReport({ ...report, payment_status: next });
      setAlert({ type: "success", msg: next === "paid" ? "Marked as paid" : "Marked as unpaid" });
    } else {
      setAlert({ type: "error", msg: "Failed to update payment" });
    }
    setTimeout(() => setAlert(null), 3000);
  }

  async function handleDelete() {
    if (!report || !canDelete) return;
    if (!confirm(`Delete report #${reportDisplayNumber(report)} for ${report.patient_name}? This cannot be undone.`)) return;
    const res = await apiRequest(`/api/reports/${report.id}`, { method: "DELETE" });
    if (res.ok) {
      router.push("/compounder/reports");
    } else {
      const d = await res.json().catch(() => ({}));
      setAlert({ type: "error", msg: d.error || "Failed to delete" });
      setTimeout(() => setAlert(null), 4000);
    }
  }

  const removeParameter = useCallback(
    async (item: ReportItemData) => {
      if (!report) return;
      if (report.reportItems.length <= 1) {
        setAlert({
          type: "error",
          msg: "Cannot remove the last parameter. Delete the report instead.",
        });
        setTimeout(() => setAlert(null), 4000);
        return;
      }
      if (!confirm(`Remove "${item.test_name}" from this report?`)) return;

      const res = await apiRequest(`/api/reports/${report.id}/items/${item.id}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        setAlert({ type: "error", msg: d.error || "Failed to remove parameter" });
        setTimeout(() => setAlert(null), 4000);
        return;
      }

      setReport({
        ...report,
        reportItems: report.reportItems.filter((i) => i.id !== item.id),
      });
      setResults((prev) => {
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
    },
    [report]
  );

  async function removeBlankFields() {
    if (!report) return;
    const ids = blankReportItemIds(report.reportItems, results);
    if (!ids.length) {
      setAlert({ type: "error", msg: "Every field on this report has a result." });
      setTimeout(() => setAlert(null), 3000);
      return;
    }
    if (ids.length >= report.reportItems.length) {
      setAlert({
        type: "error",
        msg: "Enter at least one result before removing blank fields.",
      });
      setTimeout(() => setAlert(null), 4000);
      return;
    }
    const label = ids.length === 1 ? "1 blank field" : `${ids.length} blank fields`;
    if (!confirm(`Remove ${label} from this report? Fields with a result stay.`)) return;

    setSaving(true);
    const drop = new Set(ids);
    const kept = Object.entries(results)
      .filter(([itemId]) => !drop.has(Number(itemId)))
      .map(([itemId, value]) => ({ itemId: Number(itemId), result_value: value }));
    const saved = await apiRequest(`/api/reports/${report.id}/results`, {
      method: "PUT",
      body: JSON.stringify({ results: kept }),
    });
    if (!saved.ok) {
      setSaving(false);
      setAlert({ type: "error", msg: "Failed to save results before removing blank fields." });
      setTimeout(() => setAlert(null), 4000);
      return;
    }
    const res = await apiRequest(`/api/reports/${report.id}/blank-items`, {
      method: "POST",
      body: JSON.stringify({ itemIds: ids }),
    });
    setSaving(false);
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      setAlert({ type: "error", msg: d.error || "Failed to remove blank fields" });
      setTimeout(() => setAlert(null), 4000);
      return;
    }
    setReport({
      ...report,
      reportItems: report.reportItems.filter((item) => !drop.has(item.id)),
    });
    setResults((prev) => {
      const next = { ...prev };
      for (const id of ids) delete next[id];
      return next;
    });
    setAlert({ type: "success", msg: `Removed ${label}.` });
    setTimeout(() => setAlert(null), 3000);
  }

  async function handleSave(finalize: boolean) {
    if (!report) return;
    setSaving(true);

    const payload = Object.entries(results).map(([itemId, value]) => ({
      itemId: Number(itemId),
      result_value: value,
    }));

    const res = await apiRequest(`/api/reports/${report.id}/results`, {
      method: "PUT",
      body: JSON.stringify({ results: payload }),
    });

    if (res.ok && finalize) {
      await apiRequest(`/api/reports/${report.id}/finalize`, { method: "PUT" });
    }

    setSaving(false);
    if (res.ok) {
      if (finalize) {
        router.push(`/compounder/reports/${report.id}`);
      } else {
        setAlert({ type: "success", msg: "Results saved as draft." });
        setTimeout(() => setAlert(null), 3000);
      }
    } else {
      setAlert({ type: "error", msg: "Failed to save results." });
      setTimeout(() => setAlert(null), 4000);
    }
  }

  if (loading) {
    return (
      <Box sx={{ display: "flex", minHeight: "100vh", bgcolor: "background.default" }}>
        <Sidebar role="compounder" />
        <Box sx={{ flexGrow: 1, display: "flex", alignItems: "center", justifyContent: "center" }}>
          <CircularProgress />
        </Box>
      </Box>
    );
  }

  if (!report) {
    return (
      <Box sx={{ display: "flex", minHeight: "100vh", bgcolor: "background.default" }}>
        <Sidebar role="compounder" />
        <Box sx={{ flexGrow: 1, p: 3 }}>
          <Typography color="error">Report not found</Typography>
        </Box>
      </Box>
    );
  }

  const grouped = getGroupedItems();

  return (
    <Box sx={{ display: "flex", minHeight: "100vh", bgcolor: "background.default" }}>
      <Sidebar role="compounder" />
      <Box sx={{ flexGrow: 1, p: 3, overflow: "auto" }} id="main-content" tabIndex={-1}>
        <Box sx={{ display: "flex", alignItems: "center", gap: 2, mb: 3 }}>
          <Button variant="outlined" size="small" startIcon={<ArrowBackOutlined />} onClick={() => router.push("/compounder/reports")}>
            Back
          </Button>
          <Box>
            <Typography variant="h5">Enter Results — #{reportDisplayNumber(report)}</Typography>
            <Typography variant="body2" color="text.secondary">
              {report.patient_name} • {report.patient_age} yrs {report.patient_gender ? `• ${report.patient_gender}` : ""} • {new Date(report.date).toLocaleDateString("en-IN")}
            </Typography>
          </Box>
        </Box>

        {alert && <Alert severity={alert.type} sx={{ mb: 2, borderRadius: 2 }} onClose={() => setAlert(null)}>{alert.msg}</Alert>}

        {grouped.map((group, gIdx) => (
          <ResultGroupCard
            key={group.panelName || group.items[0]?.id || gIdx}
            group={group}
            results={results}
            onChange={handleResultChange}
            onKeyDown={handleKeyDown}
            onRemove={removeParameter}
            onReorder={reorderGroup}
            inputRef={setInputRef}
          />
        ))}

        {/* Action buttons — not sticky so they never cover result inputs */}
        <Card sx={{ borderRadius: 2, mt: 2, mb: 2 }}>
          <CardContent>
            <Box sx={{ display: "flex", gap: 2, flexWrap: "wrap", mb: 2 }}>
              <Button
                variant="outlined"
                color={report.payment_status === "paid" ? "success" : "warning"}
                onClick={togglePayment}
                startIcon={<PaymentOutlined />}
              >
                {report.payment_status === "paid" ? "Paid — Mark Unpaid" : "Unpaid — Mark Paid"}
              </Button>
              {canDelete && (
                <Button variant="outlined" color="error" onClick={handleDelete} startIcon={<DeleteOutlined />}>
                  Delete Report
                </Button>
              )}
            </Box>
            <Box sx={{ display: "flex", gap: 2, flexWrap: "wrap" }}>
              <Button
                variant="outlined"
                color="warning"
                onClick={() => void removeBlankFields()}
                disabled={saving}
                startIcon={<DeleteSweepOutlined />}
              >
                Remove blank fields
              </Button>
              <Button
                variant="outlined"
                onClick={() => handleSave(false)}
                disabled={saving}
                startIcon={<SaveOutlined />}
              >
                Save Draft
              </Button>
              <Button
                variant="contained"
                onClick={() => handleSave(true)}
                disabled={saving}
                startIcon={saving ? <CircularProgress size={16} color="inherit" /> : <CheckCircleOutlined />}
              >
                {saving ? "Saving…" : "Finalize & View Report"}
              </Button>
            </Box>
          </CardContent>
        </Card>
      </Box>
    </Box>
  );
}
