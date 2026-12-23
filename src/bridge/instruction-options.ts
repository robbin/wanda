import type { CronTools } from "../policy/brain-tools.js";

export interface ChannelInstructions {
  label?: string;
  intro: string;
  includeCron?: boolean;
}
export interface InstructionsOptions { cronTools?: CronTools; captureSkillSnapshot?: boolean; indexLocalSkills?: boolean; contextOnly?: boolean; knowledgeRoot?: string; knowledgeSkills?: string[]; wandaHome?: string; sharedContextEnabled?: boolean; rosterEnabled?: boolean; defaultCwd: string; allowedRoots: string[]; stateFile: string; sessionCwd?: string; firstUserText?: string; channel?: string; channelInstructions?: ChannelInstructions }
