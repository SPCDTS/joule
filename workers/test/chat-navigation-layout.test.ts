import { expect, it } from "vitest";
import { chatChildren } from "../browser/chat-navigation";
import {
  computeJouleDockBadgePlacement,
  hidePortalSvgPool,
  rectFromCenter,
  syncPortalSvgPool,
  type PortalSvgPool,
} from "../browser/d7-app";

const day=24*60*60*1000,now=10*day;
const child=(id:string,lastActiveAt:number,status="done")=>({id,lastActiveAt,status});

it("默认仅展示最近一天内最新的五个已结束子任务，老任务等待展开",()=>{
  const items=[child("old",now-day-1),...[...Array(7).keys()].map(i=>child("recent-"+i,now-i))];
  const view=chatChildren(items,now,undefined,false);
  expect(view.items.map(item=>item.id)).toEqual(["recent-0","recent-1","recent-2","recent-3","recent-4"]);
  expect(view.hidden).toBe(3);
  expect(chatChildren([child("boundary",now-day)],now,undefined,false).items).toHaveLength(1);
  expect(chatChildren([child("old",now-day-1)],now,undefined,false)).toEqual({items:[],hidden:1});
});

it("长期运行和当前选中的旧任务始终可见，新活动重新进入默认列表",()=>{
  const items=[child("running",now-2*day,"running"),child("selected",now-3*day),child("old",now-4*day)];
  expect(chatChildren(items,now,"selected",false).items.map(item=>item.id)).toEqual(["running","selected"]);
  expect(chatChildren(items,now,undefined,false).items.map(item=>item.id)).toEqual(["running"]);
  items[2].lastActiveAt=now;
  expect(chatChildren(items,now,undefined,false).items.map(item=>item.id)).toEqual(["old","running"]);
});

it("展开保留全部任务和稳定顺序，收起后恢复限制且不修改原列表",()=>{
  const items=[child("z",now-2*day),child("b",now),child("a",now)];
  const original=items.map(item=>item.id);
  const all=chatChildren(items,now,undefined,true);
  expect(all.items.map(item=>item.id)).toEqual(["a","b","z"]);
  expect(all.hidden).toBe(1);
  expect(chatChildren(items,now,undefined,false).items.map(item=>item.id)).toEqual(["a","b"]);
  expect(items.map(item=>item.id)).toEqual(original);
});

it("模块潜入连接线复用持久 SVG 节点池并在多帧插值与状态切换中零节点重建",()=>{
  interface FakeSvgEl {
    tag:string;
    attrs:Map<string,string>;
    style:{display:string;opacity:string};
    children:FakeSvgEl[];
    setAttribute(k:string,v:string):void;
    getAttribute(k:string):string|null;
    replaceChildren(...nodes:FakeSvgEl[]):void;
    insertBefore(node:FakeSvgEl,ref:FakeSvgEl):FakeSvgEl;
  }
  let created=0;
  let replaceCount=0;
  const makeEl=(tag:string):FakeSvgEl=>({
    tag,
    attrs:new Map(),
    style:{display:"",opacity:""},
    children:[],
    setAttribute(k,v){this.attrs.set(k,v);},
    getAttribute(k){return this.attrs.get(k)??null;},
    replaceChildren(...nodes){replaceCount++;this.children=[...nodes];},
    insertBefore(node,ref){
      const idx=this.children.indexOf(ref);
      if(idx>=0)this.children.splice(idx,0,node);
      else this.children.push(node);
      return node;
    },
  });
  const svg=makeEl("svg") as unknown as SVGSVGElement;
  const createSvgEl=<K extends "path"|"rect">(tag:K)=>{
    created++;
    return makeEl(tag) as unknown as SVGElementTagNameMap[K];
  };
  let pool:PortalSvgPool|null=null;
  const pts4=[{x:100,y:120},{x:160,y:120},{x:220,y:180},{x:280,y:180}];
  pool=syncPortalSvgPool(svg,pool,pts4,"M 100.0 120.0 L 160.0 120.0 L 220.0 180.0 L 280.0 180.0","",createSvgEl);
  const initialCreated=created;
  const initialChildren=[...(svg as unknown as FakeSvgEl).children];
  expect(initialCreated).toBe(6);
  expect(replaceCount).toBe(1);
  expect(svg.style.opacity).toBe("1");

  for(let frame=1;frame<=30;frame++){
    const useTwoPts=frame%3===0;
    const pts=useTwoPts
      ?[{x:100+frame,y:120},{x:260+frame,y:120}]
      :[{x:100+frame,y:120},{x:150+frame,y:120},{x:210+frame,y:180},{x:260+frame,y:180}];
    const tone=frame%5===0?"is-fault":frame%4===0?"is-unconfigured":"";
    const d=pts.map((p,i)=>`${i===0?"M":"L"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ");
    pool=syncPortalSvgPool(svg,pool,pts,d,tone,createSvgEl);
    expect(pool.vias[0]!.style.display).toBe(useTwoPts?"none":"");
    expect(pool.vias[1]!.style.display).toBe(useTwoPts?"none":"");
    expect(pool.path.getAttribute("class")).toBe(tone?`tether-path ${tone}`:"tether-path");
  }
  expect(created).toBe(initialCreated);
  expect(replaceCount).toBe(1);
  expect((svg as unknown as FakeSvgEl).children).toEqual(initialChildren);

  hidePortalSvgPool(svg,pool);
  expect(svg.style.opacity).toBe("0");
  expect(pool.visible).toBe(false);
  pool=syncPortalSvgPool(svg,pool,pts4,"M 100.0 120.0 L 160.0 120.0 L 220.0 180.0 L 280.0 180.0","",createSvgEl);
  expect(svg.style.opacity).toBe("1");
  expect(created).toBe(initialCreated);
  expect(replaceCount).toBe(1);
});

it("由核心状态推导的停靠徽标位置在四角与侧边槽位保持边界安全且与包围盒一致",()=>{
  const jTopRight=rectFromCenter(1362,38,114.4,77);
  expect(computeJouleDockBadgePlacement(jTopRight,20,18,"chat","top-right",1440,960)).toEqual({x:1283,y:29});
  expect(computeJouleDockBadgePlacement(jTopRight,20,18,"usage","top-right",1440,960)).toEqual({x:1417,y:29});
  const jLeftCenter=rectFromCenter(78,480,114.4,77);
  expect(computeJouleDockBadgePlacement(jLeftCenter,20,18,"events","left-center",1440,960)).toEqual({x:3,y:471});
  const jBottomCenter=rectFromCenter(720,922,114.4,77);
  expect(computeJouleDockBadgePlacement(jBottomCenter,20,18,"diag","bottom-center",1440,960)).toEqual({x:779,y:913});
});
