"use client";

import Autocomplete from "@mui/material/Autocomplete";
import TextField from "@mui/material/TextField";

export const REFERRAL_DOCTORS = [
  "DR ANISH KUMAR MD",
  "DR. LEENA KUMARI MBBS DGO",
];

export default function ReferredByField({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <Autocomplete
      freeSolo
      options={REFERRAL_DOCTORS}
      value={value || null}
      inputValue={value}
      onChange={(_, next) => onChange(typeof next === "string" ? next : "")}
      onInputChange={(_, next, reason) => {
        if (reason === "input" || reason === "clear") onChange(next);
      }}
      renderInput={(params) => <TextField {...params} label="Referred by" fullWidth />}
    />
  );
}
