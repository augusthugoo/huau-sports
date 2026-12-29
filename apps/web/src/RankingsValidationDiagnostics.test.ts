import { describe, expect, it } from "vitest";
import { checkRankingCatalog, checkRankingPaste, validateRankingCatalog } from "./RankingsModel";
const valid = () => ({series:[{id:"senior",name:"Senior Team Cup",season:"2026",notes:"Reglamento\nVálido",divisions:[
  {id:"forty",name:"+40",entries:Array.from({length:24},(_,i)=>({name:`María Fernández García ${i+1}`,points:100-i}))},
  {id:"fifty",name:"+50",entries:Array.from({length:23},(_,i)=>({name:`María Fernández García ${i+1}`,points:50-i}))},
  {id:"sixty",name:"+60 Amateur",entries:Array.from({length:23},(_,i)=>({name:`Álvaro Núñez Rodríguez ${i+1}`,points:10+i/1000}))},
]}]});
describe("rankings validation diagnostics",()=>{
  it("accepts 70 rows, accents, repeated names across categories, +40/+50/+60 Amateur and decimal points",()=>{const data=valid();expect(checkRankingCatalog(data)).toEqual({ok:true,value:data});expect(validateRankingCatalog(data)).toEqual(data);});
  it("accepts named empty categories in draft",()=>{const data=valid();data.series[0]!.divisions.forEach(d=>d.entries=[]);expect(checkRankingCatalog(data)).toEqual({ok:true,value:data});});
  it("identifies blank ranking name/season and hidden division",()=>{const data=valid();data.series[0]!.name="  ";expect(checkRankingCatalog(data)).toEqual({ok:false,issue:{code:"SERIES_NAME",series:0}});data.series[0]!.name="Senior";data.series[0]!.season="";expect(checkRankingCatalog(data)).toEqual({ok:false,issue:{code:"SEASON",series:0}});data.series[0]!.season="2026";data.series[0]!.divisions[1]!.name="";expect(checkRankingCatalog(data)).toEqual({ok:false,issue:{code:"DIVISION_NAME",series:0,division:1}});});
  it("locates blank row without changing the catalog",()=>{const data=valid();data.series[0]!.divisions[1]!.entries.push({name:"",points:0});const before=JSON.stringify(data);expect(checkRankingCatalog(data)).toEqual({ok:false,issue:{code:"ENTRY_NAME",series:0,division:1,row:23}});expect(JSON.stringify(data)).toBe(before);});
  it("locates duplicate names including case and spacing, both row numbers",()=>{const data=valid();data.series[0]!.divisions[2]!.entries.push({name:"  ÁLVARO  NÚÑEZ Rodríguez 1 ",points:0});expect(checkRankingCatalog(data)).toEqual({ok:false,issue:{code:"ENTRY_DUPLICATE",series:0,division:2,row:23,previousRow:0}});});
  it("locates invalid points, blank, NaN, negative, fourth decimal",()=>{for(const points of [NaN,-1,1.1234,100000001]){const data=valid();data.series[0]!.divisions[1]!.entries[5]!.points=points;expect(checkRankingCatalog(data)).toEqual({ok:false,issue:{code:"ENTRY_POINTS",series:0,division:1,row:5}});}});
  it("pasted sheet gives exact failing row, rejects header and never partially imports",()=>{expect(checkRankingPaste("Álvaro Núñez\t1,25\nMaría Rodríguez\t3")).toEqual({ok:true,value:[{name:"Álvaro Núñez",points:1.25},{name:"María Rodríguez",points:3}]});expect(checkRankingPaste("Nombre\tPuntos\nAna\t8")).toEqual({ok:false,issue:{code:"PASTE_POINTS",row:0}});expect(checkRankingPaste("Ana\t5\nAna\t7")).toEqual({ok:false,issue:{code:"ENTRY_DUPLICATE",row:1,previousRow:0}});});
});
