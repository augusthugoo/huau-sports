import { useState } from "react";
import type { Locale } from "./i18n";

export function DuprRatingField({locale,name,value,disabled=false}: {
  locale: Locale;
  name: "duprSingles" | "duprDoubles";
  value: number | null | undefined;
  disabled?: boolean;
}) {
  const [nr,setNr]=useState(value==null || value===0);
  const [rating,setRating]=useState(value==null || value===0 ? "" : String(value));
  return <div>
    <label><span>{name==="duprSingles"?"DUPR Singles":"DUPR Doubles"}</span>
      <input name={name} type="number" min="0.001" max="8" step="0.001" value={nr?"":rating}
        disabled={disabled||nr} required={!disabled&&!nr} placeholder={nr?"NR":"3.500"} onChange={event=>setRating(event.target.value)}/>
    </label>
    <label className="registration-no-dupr-choice">
      <input type="checkbox" checked={nr} disabled={disabled} onChange={event=>setNr(event.target.checked)}/>
      <span>{locale==="en"?"Not rated (NR)":"Todavía sin rating (NR)"}</span>
    </label>
  </div>;
}
