import {describe,expect,it} from "vitest";
import {noticeKind,noticeContent,noticePalette} from "./ActionNoticeModel";
describe("global action notice semantics",()=>{
  it("does not invent a success for empty or pending state",()=>{
    const blank={busy:false,error:"",warning:"",notice:""};expect(noticeKind(blank)).toBeNull();
    expect(noticeKind({...blank,busy:true,notice:"old"})).toBe("busy");
  });
  it("keeps a partial result separate from success and prioritizes an error",()=>{
    expect(noticeKind({busy:false,error:"",warning:"reconcile",notice:"saved"})).toBe("warning");
    expect(noticeKind({busy:false,error:"FORBIDDEN",warning:"reconcile",notice:"saved"})).toBe("error");
  });
  it("preserves payment failure codes and warns about ambiguous Safari results",()=>{
    expect(noticeContent("es","error","PAYMENT_AMOUNT_INSUFFICIENT").detail).toContain("PAYMENT_AMOUNT_INSUFFICIENT");
    expect(noticeContent("es","error","The string did not match the expected pattern.").detail).toContain("antes de repetir");
    expect(noticeContent("en","warning","payment pending").title).toBe("Review required");
  });
  it("uses opaque colors with WCAG AA contrast against white",()=>{
    for(const color of Object.values(noticePalette)){
      expect(color).toMatch(/^#[0-9a-f]{6}$/i);
      const channels=[1,3,5].map(i=>parseInt(color.slice(i,i+2),16)/255).map(n=>n<=.04045?n/12.92:((n+.055)/1.055)**2.4);
      expect(1.05/(.2126*channels[0]!+.7152*channels[1]!+.0722*channels[2]!+.05)).toBeGreaterThanOrEqual(4.5);
    }
  });
});
