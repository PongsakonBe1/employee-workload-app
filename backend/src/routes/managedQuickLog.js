import express from "express";
import {createManagedQuickLogService} from "../managed-quick-log/managed-quick-log-service.mjs";
export function createManagedQuickLogRouter(options){
  const router=express.Router({caseSensitive:true,strict:true}), handle=createManagedQuickLogService(options);
  router.use((_req,res,next)=>{
    res.set("Cache-Control","private, no-store");
    return options.enabled()===true?next():res.sendStatus(404);
  });
  router.use(express.json({limit:"8kb"}));
  for(const op of ["list","manage","settings","open","save"])router.post("/"+op,async(req,res)=>{
    const outcome=await handle(op,req.get("Authorization"),req.body);
    return outcome.body===undefined?res.sendStatus(outcome.status):res.status(outcome.status).json(outcome.body);
  });
  return router;
}
