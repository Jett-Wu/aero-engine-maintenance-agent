import type { AskMode } from '../../store/appStore'

export interface PromptExample {
  label: string
  description: string
  tag: string
  text: string
  mode: AskMode
}

export const PROMPT_EXAMPLES: PromptExample[] = [
  {
    mode: 'ask',
    tag: '查条款',
    label: '核对检查条件',
    description: '查找手册中的检查项目与适用条件。',
    text: '手册列出了哪些外观检查项目？请给出适用条件和原文页码。',
  },
  {
    mode: 'ask',
    tag: '查部件',
    label: '查找传感器位置',
    description: '从资料中的文字和插图查找安装位置。',
    text: '资料中的温度传感器安装在哪里？请引用相关文字或图示。',
  },
  {
    mode: 'ask',
    tag: '比对资料',
    label: '比对检查要求',
    description: '对照手册与服务通告中同一部件的检查要求。',
    text: '手册和服务通告对该部件的检查要求有哪些差异？请分别引用出处。',
  },
  {
    mode: 'risk',
    tag: '异常读数',
    label: '评估读数异常',
    description: '找出研判异常读数所需的工况和判据。',
    text: '仪表读数出现波动。还需要哪些工况和测量信息才能判断风险？请引用依据。',
  },
  {
    mode: 'risk',
    tag: '检查发现',
    label: '分析外观异常',
    description: '结合检查记录和适用条款核对异常迹象。',
    text: '例行检查发现部件表面有磨损痕迹。应记录哪些特征以便对照手册判断风险？',
  },
  {
    mode: 'risk',
    tag: '重复事件',
    label: '核查重复告警',
    description: '结合维修记录分辨已查明和待核实的条件。',
    text: '同一告警在维护后再次出现。已有记录提供了哪些线索，还缺少哪些证据？',
  },
]
