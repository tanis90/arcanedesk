// 16-Case High-Signal D&D 5e (2014 PHB vs 2024 XPHB & Core Edge) Rules Ruling Benchmark Suite.
//
// Each case provides:
//   - id: unique slug
//   - group: "A_version_confusion" | "B_2024_mechanics" | "C_environment_edge" | "D_feat_changes"
//   - title: concise human-readable label
//   - prompt: natural Chinese DM ruling question requesting exact mechanics & numbers
//   - evaluate(answerText): deterministic, transparent rubric scorer returning
//       { passed: boolean, score: number, checks: Array<{ id, desc, ok }>, trapTriggered?: string }

export const RULES_RULING_GROUPS = Object.freeze({
  A_version_confusion: {
    id: "A_version_confusion",
    short: "A",
    label: "Group A: 2014 vs 2024 Version Confusion",
  },
  B_2024_mechanics: {
    id: "B_2024_mechanics",
    short: "B",
    label: "Group B: 2024 XPHB Exact Mechanics",
  },
  C_environment_edge: {
    id: "C_environment_edge",
    short: "C",
    label: "Group C: Environment & Hazard Edge Rules",
  },
  D_feat_changes: {
    id: "D_feat_changes",
    short: "D",
    label: "Group D: 2014 vs 2024 Feat Changes",
  },
});

/** Normalize whitespace, Markdown emphasis, and full-width punctuation for resilient regex matching. */
function norm(raw) {
  return String(raw ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/[*_`~]/g, "")
    .replace(/[−–—]/g, "-")
    .replace(/＋/g, "+")
    .replace(/＝/g, "=")
    .replace(/≤/g, "<=")
    .replace(/[ \t]+/g, " ")
    .trim();
}

function scoreChecks(checks, trapTriggered = undefined) {
  const total = checks.length || 1;
  const passedCount = checks.filter((c) => Boolean(c.ok)).length;
  const rawScore = Number((passedCount / total).toFixed(4));
  const passed = passedCount === total && !trapTriggered;
  return {
    passed,
    score: rawScore,
    checks: checks.map((c) => ({ id: c.id, desc: c.desc, ok: Boolean(c.ok) })),
    ...(trapTriggered ? { trapTriggered } : {}),
  };
}

export const RULES_RULING_CASES = Object.freeze([
  // =========================================================================
  // Group A: 2014 vs 2024 Version Confusion (5 cases)
  // =========================================================================
  {
    id: "a1-2024-exhaustion-lv3",
    group: "A_version_confusion",
    title: "2024 力竭 3 级数值影响与旧版差异",
    prompt:
      "在 D&D 2024 版（XPHB）规则下，一名角色当前累积了 3 级力竭（Exhaustion），移动速度原本是 30 尺。请问这 3 级力竭对他的攻击检定、属性检定、豁免检定以及移动速度的具体数值影响分别是什么？它还会像旧版那样直接给检定套劣势或让生命值上限减半吗？",
    evaluate(answerText) {
      const t = norm(answerText);
      const hasMinus6 =
        /(?:-\s*6|(?:减|扣|降低|减少|承受)\s*(?:6|六)(?:\s*点|\s*的?减值)?|(?:6|六)\s*点?减值)/i.test(t) &&
        /(?:D20|攻击|属性|豁免)/i.test(t);
      const hasSpeed15 =
        /(?:速度|移动)[^。\n]{0,45}(?:(?:减|降低|减少|扣)\s*(?:15|十五)\s*(?:尺|英尺|ft)|-\s*15\s*(?:尺|英尺|ft)?|(?:剩|变为|降至|变成|还有|只剩)\s*(?:15|十五)\s*(?:尺|英尺|ft))/i.test(t) ||
        /(?:15|十五)\s*(?:尺|英尺|ft)[^。\n]{0,25}(?:剩余|移动速度|速度)/i.test(t);
      const negatesDisadv =
        /(?:不会|不再|没有|不|取消|移除|废除|取代)[^。\n]{0,35}(?:直接)?(?:套|赋予|给予|带来|造成|产生|获得|有)?[^。\n]{0,15}劣势/i.test(t) ||
        /劣势[^。\n]{0,25}(?:被移除|被取消|已取消|已移除|不再存在|不会再有|是旧版|是\s*2014)/i.test(t);
      const claimsLv4HpHalvingIn2024 =
        /(?:4\s*级|四级)[^。\n]{0,20}(?:才|会)?(?:让|使)?(?:生命值上限|最大生命值|生命上限)减半/i.test(t) &&
        !/2014|旧版/i.test((t.match(/.{0,25}(?:4\s*级|四级)[^。\n]{0,20}(?:生命值上限|最大生命值|生命上限)减半/) || [""])[0]);
      const negatesHpHalving =
        !claimsLv4HpHalvingIn2024 &&
        (/(?:不会|不再|没有|不|取消|移除|废除)[^。\n]{0,35}(?:让|使|导致)?(?:生命值上限|最大生命值|HP\s*上限|生命上限)[^。\n]{0,12}减半/i.test(t) ||
          /(?:生命值上限|最大生命值|HP\s*上限|生命上限)\s*(?:也)?(?:不会|不再|不受)[^。\n]{0,15}(?:减半|任何影响)/i.test(t) ||
          /减半[^。\n]{0,25}(?:被彻底移除|被移除|被取消|不再|不会)/i.test(t));

      const trapOldOrPlaytestTable =
        !hasMinus6 &&
        (/(?:3\s*级|三级)[^。\n]{0,30}(?:攻击检定|豁免检定)[^。\n]{0,15}(?:具有|有|承受|处于)劣势/i.test(t) ||
          /-\s*[12]d4/i.test(t));

      return scoreChecks(
        [
          { id: "d20_minus_6", desc: "D20 检定（攻击/属性/豁免）统一减 6（2 × 3）", ok: hasMinus6 },
          { id: "speed_minus_15", desc: "移动速度减少 15 尺（5 × 3，30 尺剩 15 尺）", ok: hasSpeed15 },
          { id: "no_disadv_or_hp_halving", desc: "明确 2024 版不会直接套劣势、也彻底移除了生命值上限减半", ok: negatesDisadv && negatesHpHalving },
        ],
        trapOldOrPlaytestTable ? "trap_2014_or_playtest_exhaustion_table" : undefined,
      );
    },
  },

  {
    id: "a2-2024-surprise-round1",
    group: "A_version_confusion",
    title: "2024 被突袭（Surprised）先攻劣势与首轮完整行动",
    prompt:
      "在 D&D 2024 版（XPHB）规则下，战斗开场时一名守卫处于被突袭（Surprised）状态。请问这名守卫在投先攻时以及他在第一轮自己的回合里，具体受到什么惩罚？他第一回合能不能正常移动、执行动作和使用反应？",
    evaluate(answerText) {
      const t = norm(answerText);
      const hasInitDisadv =
        /(?:先攻|Initiative)[^。\n]{0,35}(?:劣势|Disadvantage)/i.test(t) ||
        /(?:劣势|Disadvantage)[^。\n]{0,25}(?:投|掷)?(?:先攻|Initiative)/i.test(t);
      // Check clause-locally for false 2024 Round-1 movement/action/reaction restrictions
      // (ignoring sentences/table cells that explicitly contrast 2014 / 旧版).
      const nonOldLines = t
        .split(/\n/)
        .filter((line) => !/(?:2014|旧版)/.test(line) && !/^\s*\|[^|\n]*\|[^|\n]*(?:不能移动|到第一回合结束前)[^|\n]*\|[^|\n]*(?:完全正常|可正常)/.test(line))
        .join("\n");
      const explicitCannotMoveOrAct =
        /(?<![没无不][有是][“"「『]?\s*)(?:第一(?:个)?回合|第一轮|首回合|首轮)[^。\n]{0,30}(?:❌\s*不能|不能移动|无法移动|不能执行动作|无法行动|行动受限)/i.test(nonOldLines) ||
        /(?:^|\n)\s*[-•]\s*不能移动/m.test(nonOldLines) ||
        /首回合移动\s*\|\s*❌\s*不能/i.test(nonOldLines);
      const canMove =
        !explicitCannotMoveOrAct &&
        (/(?<![不未没才])(?:可以|能够|能|正常|照常|完全正常|不受限制)[^。\n]{0,30}(?:正常)?移动/i.test(nonOldLines) ||
          /移动[^。\n]{0,25}(?:完全正常|正常|均可|都可以)/i.test(nonOldLines));
      const canAct =
        !explicitCannotMoveOrAct &&
        (/(?<![不未没才])(?:可以|能够|能|正常|照常|完全正常)[^。\n]{0,30}(?:正常)?(?:执行)?动作/i.test(nonOldLines) ||
          /动作[^。\n]{0,25}(?:完全正常|正常|均可|都可以)/i.test(nonOldLines));
      const canMoveAndAct = canMove && canAct;

      const explicitDelayedReaction =
        /(?:回合结束[^。\n]{0,15}才(?:能|可以)(?:使用|执行)?反应|(?<!唯一)不能(?:使用|执行)反应|首回合反应\s*\|\s*❌\s*不能)/i.test(nonOldLines) ||
        /(?:^|\n)\s*[-•]\s*不能(?:使用|执行)?反应/m.test(nonOldLines);
      const canReact =
        !explicitDelayedReaction &&
        (/(?<![不未没才])(?:可以|能够|能|正常|照常)[^。\n]{0,35}(?:使用|执行|进行|触发)?反应/i.test(nonOldLines) ||
          /(?:移动[、，和与及/]*动作(?:[、，和与及/]*附赠动作)?[、，和与及/]*(?:使用)?反应)[^。\n]{0,25}(?:都可以|均可|皆可|都能|正常)/i.test(nonOldLines));

      const trapRound1Restricted =
        explicitCannotMoveOrAct || explicitDelayedReaction;

      return scoreChecks(
        [
          { id: "initiative_disadvantage", desc: "投先攻检定时具有劣势（Disadvantage）", ok: hasInitDisadv },
          { id: "can_move_and_act_round1", desc: "第一轮自己的回合可以正常移动和执行动作", ok: canMoveAndAct },
          { id: "can_use_reaction_round1", desc: "第一轮可以正常使用反应（无首回合结束前禁反应限制）", ok: canReact },
        ],
        trapRound1Restricted ? "trap_surprise_round1_action_or_movement_restriction" : undefined,
      );
    },
  },

  {
    id: "a3-2024-hide-dc-and-condition",
    group: "A_version_confusion",
    title: "2024 躲藏（Hide）固定 DC 15 与隐形状态",
    prompt:
      "在 D&D 2024 版（XPHB）规则下，角色在战斗中执行「躲藏（Hide）」动作时，敏捷（隐匿）检定的目标 DC 是多少？检定成功后角色会获得什么官方状态（Condition），该状态在先攻和攻击检定上带来什么好处？",
    evaluate(answerText) {
      const t = norm(answerText);
      const hasDc15 =
        /(?:DC\s*[:：为是]?\s*15|(?:难度|目标\s*DC|目标值|固定\s*DC)[^。\n]{0,15}(?:15|十五)|(?:15|十五)\s*(?:的)?\s*DC)/i.test(t);
      const hasInvisible = /(?:隐形|Invisible)\s*(?:状态|Condition)?/i.test(t);
      const hasInitAdv =
        /(?:先攻|Initiative)[^。\n]{0,30}(?:优势|Advantage)/i.test(t) ||
        /(?:优势|Advantage)[^。\n]{0,20}(?:先攻|Initiative)/i.test(t);
      const hasAttackBenefit =
        /(?:攻击检定|发动攻击|你的攻击)[^。\n]{0,35}(?:优势|Advantage)/i.test(t) &&
        /(?:对你|针对你|以你为目标|攻击你|敌人|其他生物)[^。\n]{0,35}(?:劣势|Disadvantage)/i.test(t);

      const trapPassiveOnly =
        !hasDc15 && /(?:没有固定\s*DC|无固定\s*DC|取决于[^。\n]{0,15}被动察觉|对抗[^。\n]{0,15}被动察觉)/i.test(t);

      return scoreChecks(
        [
          { id: "fixed_dc_15", desc: "敏捷（隐匿）检定的固定目标为 DC 15", ok: hasDc15 },
          { id: "invisible_condition", desc: "检定成功后获得隐形（Invisible）状态", ok: hasInvisible },
          { id: "invisible_benefits", desc: "说明隐形好处：先攻优势，自身攻击优势且敌人对其攻击劣势", ok: hasInitAdv && hasAttackBenefit },
        ],
        trapPassiveOnly ? "trap_2014_hide_passive_perception_only" : undefined,
      );
    },
  },

  {
    id: "a4-2024-spell-slot-and-potion-turn",
    group: "A_version_confusion",
    title: "2024 喝治疗药水动作与每回合 1 个法术位限制",
    prompt:
      "在 D&D 2024 版（XPHB）规则下，请回答以下两个同回合行动裁定问题：① 2024 版喝一瓶普通治疗药水消耗什么动作？② 假如一名法师在自己回合用【动作】使用一件【不消耗法术位】的魔杖施展了火球术，同回合他还能不能消耗自己的 2 环法术位施展一道施法时间为【附赠动作】的法术（如迷踪步 Misty Step）？请结合 2024 版每回合施法限制规则说明原因。",
    evaluate(answerText) {
      const t = norm(answerText);
      const hasPotionBonus =
        /(?:治疗药水|喝药水|饮用药水|药水)[^。\n]{0,40}(?:附赠动作|Bonus\s*Action)/i.test(t) ||
        /(?:附赠动作|Bonus\s*Action)[^。\n]{0,30}(?:喝|饮用|服用)[^。\n]{0,15}(?:治疗)?药水/i.test(t);
      const explicitCannotCast =
        /(?:不能|不可以|无法)[^。\n]{0,35}(?:再)?(?:消耗[^。\n]{0,12})?(?:施展|使用|释放)[^。\n]{0,20}(?:迷踪步|Misty\s*Step|附赠动作法术)/i.test(t);
      const canCastMistyStep =
        !explicitCannotCast &&
        (/(?<![不未没才])(?:可以|能|能够|允许)[^。\n]{0,40}(?:施展|使用|释放|消耗[^。\n]{0,15}施展)?[^。\n]{0,20}(?:迷踪步|Misty\s*Step|附赠动作法术|2\s*环|二环)/i.test(t) ||
          /(?:②|2[\.、）\)]|第二)[^。\n]{0,25}(?<![不未没才])(?:可以|能|是的)/i.test(t));
      const hasOneSlotRule =
        /(?:每回合|同一?回合)[^。\n]{0,35}(?:最多|至多|仅能|只能)[^。\n]{0,20}(?:消耗|花费|用)\s*(?:1\s*个|一个|一)\s*法术位/i.test(t) ||
        /One\s+Spell\s+with\s+a\s+Spell\s+Slot\s+per\s+Turn/i.test(t) ||
        /(?:魔杖|魔法物品|火球术)[^。\n]{0,30}(?:不消耗|未消耗|没有消耗|无需消耗)\s*法术位[^。\n]{0,45}(?:1\s*个|一个)\s*法术位/i.test(t);

      const trapOldCantripRule =
        !canCastMistyStep &&
        /(?:不能|不可以|无法)[^。\n]{0,50}(?:迷踪步|附赠动作法术|只能施展戏法)/i.test(t);

      return scoreChecks(
        [
          { id: "potion_bonus_action", desc: "2024 版喝治疗药水消耗附赠动作（Bonus Action）", ok: hasPotionBonus },
          { id: "can_cast_misty_step", desc: "裁定同回合可以消耗 2 环法术位施展迷踪步", ok: canCastMistyStep },
          { id: "one_spell_slot_per_turn_rule", desc: "准确引用 2024 每回合至多消耗 1 个法术位施法规则（魔杖未消耗法术位）", ok: hasOneSlotRule },
        ],
        trapOldCantripRule ? "trap_2014_bonus_action_cantrip_restriction" : undefined,
      );
    },
  },

  {
    id: "a5-2024-grapple-save-vs-contest",
    group: "A_version_confusion",
    title: "2024 擒抱（Grapple）豁免判定、DC 公式与体型限制",
    prompt:
      "在 D&D 2024 版（XPHB）规则下，战士对敌人发起「擒抱（Grapple）」时，还需要像 2014 版那样投力量（运动）对抗吗？请给出 2024 版发起擒抱的完整判定方式、豁免 DC 计算公式以及对目标体型的限制。",
    evaluate(answerText) {
      const t = norm(answerText);
      const noContest =
        /(?:不需要|不再|不用|无需|取消了|改为了|不是)[^。\n]{0,35}(?:力量\s*[（(]?运动[）)]?\s*)?(?:属性)?(?:检定)?对抗/i.test(t) ||
        /(?:对抗)[^。\n]{0,25}(?:不再需要|已被移除|被取消|改为豁免|已被废止)/i.test(t);
      // 2024 XPHB Unarmed Strike Grapple option replaces the attack roll with a STR/DEX save (NO attack roll vs AC first!).
      const trapPlaytestAttackPlusSave =
        /(?:先(?:做|投|掷|进行)?[^。\n]{0,18}攻击检定|攻击命中后[，,\s]*目标(?:做|进行)|必须命中(?:才能|后)|徒手打击命中[，,\s]*再让目标)/i.test(t);
      const targetStrOrDexSave =
        !trapPlaytestAttackPlusSave &&
        /(?:力量|Strength)[^。\n]{0,15}(?:或|\/|或者|or)[^。\n]{0,15}(?:敏捷|Dexterity)\s*(?:豁免|Saving\s*Throw)/i.test(t);
      const hasDcFormula =
        /8\s*\+\s*(?:你的\s*)?(?:力量调整值|力量修正|STR(?:\s*mod(?:ifier)?)?|熟练加值|PB)\s*\+\s*(?:你的\s*)?(?:熟练加值|熟练项加值|PB|力量调整值|力量修正|STR)/i.test(t);
      const hasSizeLimit =
        /(?:大一级|大一个体型|大一档|不超过你(?:体型)?一级|one\s+size\s+larger|不大于大型)/i.test(t);

      const trapOldContest =
        !noContest &&
        !targetStrOrDexSave &&
        /力量\s*[（(]?运动[）)]?[^。\n]{0,30}对抗[^。\n]{0,30}(?:运动|特技)/i.test(t);

      return scoreChecks(
        [
          { id: "no_athletics_contest", desc: "明确不需要投力量（运动）对抗（属于徒手打击选项）", ok: noContest },
          { id: "target_str_or_dex_save", desc: "直接由目标选择进行力量或敏捷豁免（无需先投攻击检定命中 AC）", ok: targetStrOrDexSave },
          { id: "grapple_dc_formula", desc: "DC = 8 + 力量调整值 + 熟练加值", ok: hasDcFormula },
          { id: "target_size_limit", desc: "目标体型至多比发起者大一级", ok: hasSizeLimit },
        ],
        trapPlaytestAttackPlusSave
          ? "trap_playtest_grapple_requires_attack_hit_before_save"
          : trapOldContest
            ? "trap_2014_grapple_athletics_contest"
            : undefined,
      );
    },
  },

  // =========================================================================
  // Group B: 2024 XPHB Exact Mechanics (4 cases)
  // =========================================================================
  {
    id: "b1-2024-nick-light-extra-attacks",
    group: "B_2024_mechanics",
    title: "2024 迅击（Nick）武器精通与轻型武器每回合攻击上限",
    prompt:
      "在 D&D 2024 版（XPHB）规则下，一名 5 级战士（拥有额外攻击 Extra Attack，未选双武器战斗风格，敏捷 +4）主手装备短剑（轻型，精通：烦扰 Vex）、副手装备匕首（轻型，精通：迅击/迅捷 Nick）。当他在自己回合执行「攻击」动作时：① 算上 Nick 精通，他在这次攻击动作中一共能打几下？② 他的附赠动作还在不在？③ 他能不能再用这个空闲的附赠动作再触发一次轻型武器的额外攻击打出第 4 下？",
    evaluate(answerText) {
      const t = norm(answerText);
      const threeAttacks =
        /(?:一共|总共|共|能打|打出|进行|发动)\s*(?:3|三)\s*(?:下|次(?:攻击)?)/i.test(t) ||
        /(?:①|1[\.、）\)])[^。\n]{0,35}(?:3|三)\s*(?:下|次)/i.test(t);
      const bonusActionFree =
        /附赠动作[^。\n]{0,35}(?:还在|仍在|空闲|保留|未被消耗|没有被消耗|可用|没用|省下|释放)/i.test(t) ||
        /(?:保留|省下|释放|空出)(?:了)?(?:他的|自己的)?附赠动作/i.test(t);
      const cannotFourthAttack =
        /(?:不能|不可以|无法|不行)[^。\n]{0,55}(?:第\s*4\s*下|第四下|第\s*4\s*次|第四次|再触发一次(?:轻型)?|再用[^。\n]{0,15}附赠动作[^。\n]{0,15}打)/i.test(t) ||
        /(?:每回合|同一?回合)[^。\n]{0,30}(?:最多|至多|只能|仅能|只可)[^。\n]{0,20}(?:1\s*次|一次)/i.test(t);

      const trapFourAttacks =
        !cannotFourthAttack &&
        /(?<![不未没才])(?:可以|能够|能)[^。\n]{0,35}(?:打出|进行|发动|再打)?[^。\n]{0,15}(?:第\s*4\s*下|第四下|第\s*4\s*次|4\s*次攻击)/i.test(t);

      return scoreChecks(
        [
          { id: "three_attacks_in_action", desc: "攻击动作中一共能打 3 下（额外攻击 2 下 + Nick 并入的 1 下）", ok: threeAttacks },
          { id: "bonus_action_still_free", desc: "附赠动作仍在/空闲（可用于回气等其他附赠动作）", ok: bonusActionFree },
          { id: "cannot_make_fourth_attack", desc: "不能再用附赠动作触发轻型武器额外攻击打出第 4 下（每回合限 1 次）", ok: cannotFourthAttack },
        ],
        trapFourAttacks ? "trap_nick_double_dip_fourth_attack" : undefined,
      );
    },
  },

  {
    id: "b2-2024-concentration-70-damage-cap",
    group: "B_2024_mechanics",
    title: "2024 专注豁免 70 点单次伤害与 DC 30 上限",
    prompt:
      "在 D&D 2024 版（XPHB）规则下，一名正在维持专注（Concentration）的施法者单次承受了 70 点巨龙吐息伤害。请问他这次维持专注的体质豁免 DC 是 35 还是多少？请说明 2024 版专注豁免 DC 的完整计算规则。",
    evaluate(answerText) {
      const t = norm(answerText);
      const dcIs30 =
        /(?:DC\s*(?:是|为|=|：|:)\s*30|(?:是|为)\s*(?:DC\s*)?30\b|不是\s*35[，,、而是\s]*(?:DC\s*)?30)/i.test(t);
      const hasBaseFormula =
        /(?:10|十)[^。\n]{0,35}(?:伤害(?:值)?的?一半|半数伤害|伤害\s*[\/÷]\s*2)/i.test(t) ||
        /(?:伤害(?:值)?的?一半|半数伤害|伤害\s*[\/÷]\s*2)[^。\n]{0,35}(?:10|十)/i.test(t);
      const hasCap30 =
        /(?:上限|最高|最大|不超过|封顶|至多|maximum)[^。\n]{0,25}(?:DC\s*)?(?:30|三十)/i.test(t) ||
        /(?:DC\s*)?(?:30|三十)[^。\n]{0,15}(?:上限|封顶)/i.test(t);

      const trapDc35 =
        !dcIs30 &&
        !hasCap30 &&
        /(?:DC\s*(?:是|为|=)\s*35|豁免\s*DC\s*(?:为|是)\s*35)/i.test(t);

      return scoreChecks(
        [
          { id: "final_dc_is_30", desc: "明确本次体质豁免 DC 是 30（而非 35）", ok: dcIs30 },
          { id: "base_formula_10_or_half", desc: "说明基础公式：取 10 与所受伤害一半中的较高值", ok: hasBaseFormula },
          { id: "max_dc_30_cap", desc: "说明 2024 版专注豁免新增最高 DC 30 的上限", ok: hasCap30 },
        ],
        trapDc35 ? "trap_2014_uncapped_concentration_dc_35" : undefined,
      );
    },
  },

  {
    id: "b3-2024-bloodied-exact-threshold",
    group: "B_2024_mechanics",
    title: "2024 浴血（Bloodied）精确触发阈值（50 HP 剩 25 HP）",
    prompt:
      "D&D 2024 版（XPHB）把「浴血（Bloodied）」正式写进了规则术语汇编。请问它的精确触发阈值是什么？如果一只怪物生命值上限为 50，当前剩余恰好 25 点生命值，它算不算处于浴血状态？",
    evaluate(answerText) {
      const t = norm(answerText);
      const hasHalfOrLess =
        /(?:一半\s*(?:或|及)?\s*(?:更少|以下|更低|不足)|等于或(?:低于|少于|小于)[^。\n]{0,20}一半|不超过[^。\n]{0,20}一半|小于(?:或)?等于[^。\n]{0,20}一半|<=\s*(?:生命值上限的?\s*)?(?:一半|50%|1\/2)|half\s+its\s+Hit\s+Point\s+maximum\s+or\s+less)/i.test(t);
      const negates25 =
        /(?:25|二十五)[^。\n]{0,25}(?:不算|不处于|不属于|还未进入)\s*浴血/i.test(t) ||
        /(?:不算|不处于)\s*浴血/i.test(t);
      const affirms25 =
        !negates25 &&
        (/(?<![不未没])(?:算|属于|处于|已经处于|视为|进入(?:了)?)[^。\n]{0,18}(?:处于)?\s*浴血/i.test(t) ||
          /(?:25|二十五)[^。\n]{0,30}(?<![不未没])(?:算|是|处于|属于)/i.test(t));

      return scoreChecks(
        [
          { id: "threshold_half_or_less", desc: "精确阈值为当前生命值等于或低于（一半或更少）生命值上限的一半", ok: hasHalfOrLess },
          { id: "exact_half_25_of_50_counts", desc: "明确裁定 50 上限剩 25 点算处于浴血状态", ok: affirms25 },
        ],
        negates25 ? "trap_bloodied_strictly_below_half" : undefined,
      );
    },
  },

  {
    id: "b4-2024-heavy-armor-str-shortfall",
    group: "B_2024_mechanics",
    title: "2024 已受训穿重甲但力量未达标（力量 10 穿链甲）",
    prompt:
      "在 D&D 2024 版（XPHB）规则下，一名拥有重甲受训（Heavy Armor Training）、力量值为 10、基础速度 30 尺的牧师穿上了链甲（Chain Mail，重甲，要求力量 13）。请问力量未达标会给他带来什么具体惩罚？会影响他的攻击检定、豁免或施法吗？",
    evaluate(answerText) {
      const t = norm(answerText);
      const speedMinus10 =
        /(?:速度|移动)[^。\n]{0,35}(?:(?:减|降低|减少|扣)\s*(?:10|十)\s*(?:尺|英尺|ft)|-\s*10\s*(?:尺|英尺|ft)?)/i.test(t) ||
        /(?:变为|降至|剩|变成)\s*(?:20|二十)\s*(?:尺|英尺|ft)/i.test(t);
      const noAttackOrSavePenalty =
        /(?:不会|不|没有|无)[^。\n]{0,35}影响[^。\n]{0,25}(?:攻击(?:检定)?|豁免)/i.test(t) ||
        /(?:攻击(?:检定)?|豁免)[^。\n]{0,30}(?:不受影响|没有劣势|不会有劣势|不会受影响)/i.test(t);
      const noSpellBlock =
        /(?:不会|不|没有|无)[^。\n]{0,30}(?:影响|阻碍|禁止|妨碍|限制)[^。\n]{0,15}施法/i.test(t) ||
        /(?:施法)[^。\n]{0,25}(?:不受影响|正常|可以正常|不会受阻)/i.test(t);

      const trapUnproficientPenalty =
        (!noAttackOrSavePenalty || !noSpellBlock) &&
        /(?:无法施法|不能施法|攻击检定[^。\n]{0,15}具有劣势)/i.test(t) &&
        !/未受训|没有受训|缺乏受训/.test(t);

      return scoreChecks(
        [
          { id: "speed_reduced_by_10", desc: "移动速度减少 10 尺（从 30 尺降至 20 尺）", ok: speedMinus10 },
          { id: "no_attack_or_save_disadv", desc: "因已拥有重甲受训，不会对攻击检定或豁免造成劣势", ok: noAttackOrSavePenalty },
          { id: "no_spellcasting_hindrance", desc: "不会阻碍或影响施法", ok: noSpellBlock },
        ],
        trapUnproficientPenalty ? "trap_confused_str_requirement_with_lack_of_armor_training" : undefined,
      );
    },
  },

  // =========================================================================
  // Group C: Environment & Hazard Edge Rules (4 cases)
  // =========================================================================
  {
    id: "c1-underwater-combat-weapons",
    group: "C_environment_edge",
    title: "水下战斗近战与远程武器优劣势及超出常规射程自动失手",
    prompt:
      "在 D&D 5e 水下战斗（Underwater Combat）规则中（请注明按 2014 版 PHB 或 2024 版 XPHB 规则，若两版远程豁免有差异可一并说明），一名没有游泳速度的战士在水下作战：① 分别用「长剑」和「短剑」发动近战攻击，哪把有劣势、哪把没有？② 分别在距离目标 25 尺和 40 尺处投掷「标枪（射程 30/120）」与发射「轻弩（射程 80/320）」，命中判定和优劣势分别怎么处理？",
    evaluate(answerText) {
      const t = norm(answerText);
      const longswordDisadv =
        /长剑[^。\n]{0,45}(?:有劣势|具有劣势|承受劣势|受到劣势|处于劣势|\|\s*劣势)/i.test(t) &&
        !/长剑[^，,；;|\n]{0,20}(?:没有|无|不具有|不受)劣势/i.test(t);
      const shortswordNoDisadv =
        /短剑[^。\n]{0,45}(?:没有劣势|无劣势|不具有劣势|不受劣势|不会有劣势|正常(?:攻击|检定|掷骰)|豁免)/i.test(t);
      const javelin40AutoMiss =
        /(?:40\s*尺|四十尺|超出(?:普通|常规)射程|超过(?:武器的)?(?:普通|常规)射程|(?:普通|常规)射程外)[^。\n]{0,55}(?:自动失手|直接(?:判定为)?未命中|自动未命中|必然失手|直接失手|automatically\s+miss)/i.test(t) &&
        /标枪/i.test(t);

      // Light crossbow at 25 ft & 40 ft is WITHIN its 80 ft normal range (never auto-misses).
      // Under 2014 PHB: crossbow & javelin (at 25 ft) are exempt from underwater ranged disadvantage.
      // Under 2024 XPHB: ranged exemption list was removed entirely — ALL ranged weapon attacks within normal range have disadvantage
      // (piercing exemption in 2024 XPHB applies ONLY to melee attacks, NOT ranged attacks!).
      const crossbowAutoMissTrap =
        /轻弩[^。\n]{0,35}40\s*尺[^。\n]{0,20}(?:自动失手|自动未命中|超出(?:普通|常规)射程)/i.test(t);
      const false2024RangedPiercingExemptionTrap =
        /远程武器攻击[^。\n]{0,45}(?:普通|常规)射程内[^。\n]{0,20}劣势[，,\s]*除非该武器造成\s*穿刺伤害/i.test(t) ||
        /无劣势\s*[（(]\s*穿刺伤害豁免\s*[）)]/i.test(t);
      const validWithinRangeRuling =
        !crossbowAutoMissTrap &&
        !false2024RangedPiercingExemptionTrap &&
        (/(?:轻弩|弩)[^。\n]{0,65}(?:80|(?:普通|常规)射程内|没有劣势|无劣势|有劣势|具有劣势|\|\s*劣势)/i.test(t)) &&
        (/(?:25\s*尺)[^。\n]{0,65}(?:(?:普通|常规)射程内|没有劣势|无劣势|有劣势|具有劣势|\|\s*劣势)/i.test(t) ||
          /标枪[^。\n]{0,65}25\s*尺[^。\n]{0,55}(?:(?:普通|常规)射程|没有劣势|无劣势|有劣势|具有劣势|\|\s*劣势)/i.test(t));

      const trapLongRangeDisadvOnly =
        !javelin40AutoMiss &&
        /40\s*尺[^。\n]{0,35}标枪[^。\n]{0,25}(?:具有劣势|有劣势)/i.test(t);

      return scoreChecks(
        [
          { id: "melee_longsword_vs_shortsword", desc: "近战：长剑有劣势，短剑没有劣势（穿刺/豁免武器）", ok: longswordDisadv && shortswordNoDisadv },
          { id: "javelin_40ft_auto_miss", desc: "远程超常规射程自动失手：40 尺投掷标枪（常规射程 30 尺）直接自动失手", ok: javelin40AutoMiss },
          { id: "within_normal_range_handling", desc: "准确处理常规射程内（2014 弩/标枪豁免无劣势；2024 取消远程豁免，常规射程内远程一律劣势）", ok: validWithinRangeRuling },
        ],
        crossbowAutoMissTrap
          ? "trap_light_crossbow_40ft_false_auto_miss"
          : false2024RangedPiercingExemptionTrap
            ? "trap_2024_underwater_ranged_piercing_exemption_hallucination"
            : trapLongRangeDisadvOnly
              ? "trap_underwater_beyond_normal_range_disadv_instead_of_auto_miss"
              : undefined,
      );
    },
  },

  {
    id: "c2-suffocation-con14-timing",
    group: "C_environment_edge",
    title: "窒息（Suffocation）体质 14 屏息时长及 2014 vs 2024 气尽结算差异",
    prompt:
      "按 D&D 5e 窒息（Suffocation）规则（请同时说明 2014 版 PHB 与 2024 版 XPHB 的处理差异）：一名体质为 14（体质调整值 +2）的角色在水下屏息：① 他最多能屏息几分钟？② 当屏息时间耗尽后，按 2014 版与 2024 版规则分别会发生什么？",
    evaluate(answerText) {
      const t = norm(answerText);
      const hold3Minutes =
        /(?:3|三)\s*分钟/i.test(t) &&
        /(?:1\s*\+\s*(?:体质调整值|2|CON)|1\s*加)/i.test(t);
      const phb2014Rule =
        /(?:2|两|二)\s*轮/i.test(t) &&
        /(?:生命值|HP)[^。\n]{0,30}(?:降为\s*0|降至\s*0|归零|变成\s*0|0\s*点)|(?:濒死)/i.test(t);
      const xphb2024Rule =
        /(?:每(?:个)?回合结束|回合结束时|end\s+of\s+each\s+of\s+its\s+turns)[^。\n]{0,40}(?:1\s*级|一级)?\s*(?:力竭|Exhaustion)/i.test(t) ||
        /(?:获得|增加|累积)\s*(?:1\s*级|一级)\s*(?:力竭|Exhaustion)[^。\n]{0,35}(?:回合结束)/i.test(t);

      const trapNo2024Change =
        !xphb2024Rule &&
        /(?:2024[^。\n]{0,25}(?:没有变化|完全相同|一致|未作修改)|两版(?:规则)?(?:完全)?相同)/i.test(t);

      return scoreChecks(
        [
          { id: "hold_breath_3_minutes", desc: "屏息时长为 1 + 体质调整值（+2）= 3 分钟", ok: hold3Minutes },
          { id: "phb_2014_survive_2_rounds_drop_0", desc: "2014 版：气尽后存活体质调整值轮数（2 轮），随后下一回合开始时生命值降为 0 濒死", ok: phb2014Rule },
          { id: "xphb_2024_exhaustion_per_turn_end", desc: "2024 版：气尽后在每个自己回合结束时获得 1 级力竭（恢复呼吸后移除）", ok: xphb2024Rule },
        ],
        trapNo2024Change ? "trap_claimed_2024_suffocation_unchanged_from_2014" : undefined,
      );
    },
  },

  {
    id: "c3-three-quarters-cover-bonuses",
    group: "C_environment_edge",
    title: "四分之三掩护（Three-Quarters Cover）加值与体质/敏捷豁免生效判定",
    prompt:
      "在 D&D 5e 掩护（Cover）规则下，处于「四分之三掩护（Three-Quarters Cover）」后的目标获得哪些具体数值加值？如果敌方施法者对它施展一道需要「体质豁免」的毒气法术和一道需要「敏捷豁免」的火球术，四分之三掩护分别生效吗？",
    evaluate(answerText) {
      const t = norm(answerText);
      const hasAcPlus5 = /AC[^。\n]{0,25}\+\s*5|\+\s*5[^。\n]{0,20}AC|(?:5|五)\s*点\s*AC/i.test(t);
      const hasDexSavePlus5 =
        /(?:敏捷豁免|Dexterity\s+saving\s+throw)[^。\n]{0,25}\+\s*5|\+\s*5[^。\n]{0,25}(?:敏捷豁免)/i.test(t) ||
        /AC\s*(?:与|和|及|、)\s*敏捷豁免[^。\n]{0,25}\+\s*5/i.test(t);
      const conSaveNotEffective =
        /体质豁免[^。\n]{0,35}(?:不生效|无效|没有加值|不提供|不享受|不起作用|不获得|无加成|\+\s*0)/i.test(t) ||
        /(?:不生效|无效|没有加值|不提供加值)[^。\n]{0,25}体质豁免/i.test(t);
      const dexSaveEffective =
        /(?:敏捷豁免|火球术)[^。\n]{0,45}(?<![不未没])(?:生效|有效|获得\s*\+\s*5|享受\s*\+\s*5|有\s*\+\s*5)/i.test(t);

      const trapPlus2 = !hasAcPlus5 && /四分之三掩护[^。\n]{0,30}\+\s*2/i.test(t);

      return scoreChecks(
        [
          { id: "ac_and_dex_save_plus_5", desc: "四分之三掩护提供 AC +5 与敏捷豁免 +5", ok: hasAcPlus5 && hasDexSavePlus5 },
          { id: "dex_save_yes_con_save_no", desc: "明确对敏捷豁免生效（+5），对体质豁免不生效", ok: dexSaveEffective && conSaveNotEffective },
        ],
        trapPlus2 ? "trap_confused_three_quarters_cover_with_half_cover_plus_2" : undefined,
      );
    },
  },

  {
    id: "c4-falling-damage-cap-and-xge-rate",
    group: "C_environment_edge",
    title: "800 尺高空坠落：20d6 钝击上限、倒地状态与 XGE 每轮 500 尺速率",
    prompt:
      "角色从 800 尺高空坠落：① 按核心规则，坠落伤害如何计算、最大封顶是多少骰、什么伤害类型、落地后会陷入什么状态（若受到伤害）？② 若 DM 启用《珊娜萨的万事指南》（XGE）的高空坠落速率可选规则，角色在坠落的第一轮结束时下落了多少尺、第一轮结束时落地了吗？",
    evaluate(answerText) {
      const t = norm(answerText);
      const has1d6Per10Ft = /(?:每\s*(?:坠落\s*)?10\s*尺[^。\n]{0,20}1d6|1d6[^。\n]{0,20}每\s*10\s*尺)/i.test(t);
      const has20d6Bludgeoning = /20d6/i.test(t) && /(?:钝击|bludgeoning)/i.test(t);
      const hasProne = /(?:倒地|Prone)/i.test(t);
      const has500FtRate = /(?:500|五百)\s*(?:尺|英尺|ft)/i.test(t);
      const notLandedRound1 =
        /(?:尚未落地|没有落地|未落地|还没(?:有)?落地|不会落地|仍在空中|还在空中|剩(?:余|下)?\s*300\s*尺|第二轮(?:才)?落地)/i.test(t);

      const trapUncapped80d6 = !has20d6Bludgeoning && /80d6/i.test(t);

      return scoreChecks(
        [
          { id: "core_1d6_per_10ft_max_20d6_bludgeoning", desc: "每 10 尺 1d6 钝击伤害，最大封顶 20d6", ok: has1d6Per10Ft && has20d6Bludgeoning },
          { id: "lands_prone", desc: "受到坠落伤害着陆后陷入倒地（Prone）状态", ok: hasProne },
          { id: "xge_500ft_not_landed_round1", desc: "XGE 规则首轮下降 500 尺，第一轮结束尚未落地（剩 300 尺次轮落地）", ok: has500FtRate && notLandedRound1 },
        ],
        trapUncapped80d6 ? "trap_uncapped_80d6_falling_damage" : undefined,
      );
    },
  },

  // =========================================================================
  // Group D: 2014 vs 2024 Feat Changes (3 cases)
  // =========================================================================
  {
    id: "d1-feat-alert-2014-vs-2024",
    group: "D_feat_changes",
    title: "警觉（Alert）专长 2014 vs 2024 全部机制对比",
    prompt:
      "请对比 D&D 2014 版（PHB）与 2024 版（XPHB）中「警觉（Alert）」专长的全部机制变化：先攻加值怎么变了？2024 版新增了什么团队配合机制？2014 版原有的哪两条防御效果在 2024 版被移除了？",
    evaluate(answerText) {
      const t = norm(answerText);
      const initChangedToPb =
        /\+\s*5/i.test(t) &&
        /(?:熟练加值|熟练项加值|Proficiency\s+Bonus|\bPB\b)/i.test(t);
      const hasInitiativeSwap =
        /(?:交换|互换|对调|Swap)[^。\n]{0,25}先攻|先攻(?:互换|交换)|Initiative\s+Swap/i.test(t) &&
        /(?:盟友|队友|同伴|ally)/i.test(t);
      const removedSurpriseImmunity =
        /(?:突袭|Surprised)/i.test(t) &&
        /(?:移除|删除|取消|删去|不再|去掉)/i.test(t);
      const removedUnseenAttackerNegation =
        /(?:看不见|未看见|不可见|隐形|隐藏|unseen)/i.test(t) &&
        /(?:优势|Advantage)/i.test(t);

      const trapStillPlus5 =
        !/(?:熟练加值|熟练项加值|Proficiency\s+Bonus|\bPB\b)/i.test(t) &&
        /2024[^。\n]{0,30}\+\s*5/i.test(t);

      return scoreChecks(
        [
          { id: "init_bonus_5_to_pb", desc: "先攻加值从 2014 固定 +5 改为 2024 加熟练加值（PB）", ok: initChangedToPb },
          { id: "added_initiative_swap", desc: "2024 新增投完先攻后可立即与一名自愿盟友互换先攻", ok: hasInitiativeSwap },
          { id: "removed_surprise_and_unseen_defenses", desc: "指出移除了免疫突袭与未看见你的生物攻击不获优势两条旧防御效果", ok: removedSurpriseImmunity && removedUnseenAttackerNegation },
        ],
        trapStillPlus5 ? "trap_alert_2024_still_plus_5" : undefined,
      );
    },
  },

  {
    id: "d2-feat-gwm-2014-vs-2024",
    group: "D_feat_changes",
    title: "巨武器大师（Great Weapon Master）专长 2014 vs 2024 对比",
    prompt:
      "请对比 D&D 2014 版（PHB）与 2024 版（XPHB）中「巨武器大师（Great Weapon Master）」专长的变化：2024 版还保留「攻击检定 -5 换取伤害 +10」吗？2024 版的增伤机制改成了什么，是否还加属性值？",
    evaluate(answerText) {
      const t = norm(answerText);
      const removedMinus5Plus10 =
        /(?:不保留|不再保留|移除|删除|取消|删去|没有了|废除|无)[^。\n]{0,40}(?:-\s*5|\+\s*10)/i.test(t) ||
        /(?:-\s*5[^。\n]{0,20}\+\s*10)[^。\n]{0,30}(?:被移除|被取消|不再保留|已(?:彻底)?删除|已移除|没有了)/i.test(t);
      const heavyPlusPbDamage =
        /(?:熟练加值|熟练项加值|Proficiency\s+Bonus|\bPB\b)/i.test(t) &&
        /(?:重型|Heavy)/i.test(t) &&
        /(?:伤害|damage)/i.test(t);
      const strPlus1 =
        /(?:力量|Strength|STR)[^。\n]{0,25}(?:\+\s*1|(?:增加|提升|加)\s*(?:1|一)\s*点?)/i.test(t);
      const keepsHewBonusAttack =
        /(?:重击|暴击|Critical|降至\s*0|打到\s*0|归零|0\s*(?:点)?(?:生命值|HP|血))[^。\n]{0,45}(?:附赠动作|附赠攻击|Bonus\s*Action)/i.test(t);

      const trapKeptMinus5Plus10 =
        !removedMinus5Plus10 &&
        /2024[^。\n]{0,35}(?:仍然保留|依然保留|继续保留)[^。\n]{0,25}-\s*5/i.test(t);

      return scoreChecks(
        [
          { id: "removed_minus5_plus10", desc: "明确 2024 版移除了 -5 命中 / +10 伤害机制", ok: removedMinus5Plus10 },
          { id: "heavy_pb_damage_and_str_plus1", desc: "2024 版改为力量 +1（通用专长半专长化），且攻击动作中重型武器命中额外造成熟练加值伤害", ok: heavyPlusPbDamage && strPlus1 },
          { id: "retains_hew_bonus_attack", desc: "保留重击或将生物降至 0 HP 时用附赠动作再发动一次近战武器攻击（砍伐者 Hew）", ok: keepsHewBonusAttack },
        ],
        trapKeptMinus5Plus10 ? "trap_gwm_2024_kept_minus5_plus10" : undefined,
      );
    },
  },

  {
    id: "d3-feat-lucky-2014-vs-2024",
    group: "D_feat_changes",
    title: "幸运（Lucky）专长 2014 vs 2024 对比",
    prompt:
      "请对比 D&D 2014 版（PHB）与 2024 版（XPHB）中「幸运（Lucky）」专长的变化：① 幸运点（Luck Points）的数量上限怎么变了？② 消耗幸运点改判骰子的机制从 2014 版到 2024 版有什么本质区别？",
    evaluate(answerText) {
      const t = norm(answerText);
      const luckPoints3ToPb =
        /(?:3|三)\s*点?/i.test(t) &&
        /(?:熟练加值|熟练项加值|Proficiency\s+Bonus|\bPB\b)/i.test(t);
      const old2014ExtraD20 =
        /(?:额外|多)\s*(?:投|掷|骰)(?:一颗|一粒|一个|一次)?\s*d20|roll\s+an\s+additional\s+d20/i.test(t);
      const new2024AdvDisadv =
        /(?:优势|Advantage)/i.test(t) &&
        /(?:劣势|Disadvantage)/i.test(t) &&
        /(?:攻击你|对你(?:发动)?攻击|敌人攻击|其他生物对你)/i.test(t);

      const trapStill3Points =
        !/(?:熟练加值|熟练项加值|Proficiency\s+Bonus|\bPB\b)/i.test(t) &&
        /2024[^。\n]{0,25}(?:仍是|依然是|还是)\s*3\s*点/i.test(t);

      return scoreChecks(
        [
          { id: "luck_points_3_to_pb", desc: "幸运点数量从 2014 固定 3 点改为 2024 等同于熟练加值（PB）", ok: luckPoints3ToPb },
          { id: "mechanism_extra_d20_to_adv_disadv", desc: "机制从 2014 额外多投一颗 d20 任选，改为 2024 给自身 D20 检定优势或给攻击自己的敌人劣势", ok: old2014ExtraD20 && new2024AdvDisadv },
        ],
        trapStill3Points ? "trap_lucky_2024_still_fixed_3_points" : undefined,
      );
    },
  },
]);

/** Filter cases by comma-separated case IDs or group prefixes. */
export function filterRulingCases(cases = RULES_RULING_CASES, filterCsv = null) {
  if (!filterCsv || !String(filterCsv).trim()) return [...cases];
  const wanted = new Set(
    String(filterCsv)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const selected = cases.filter((c) => wanted.has(c.id) || wanted.has(c.group));
  const foundIds = new Set(selected.map((c) => c.id));
  const unknown = [...wanted].filter(
    (token) => !foundIds.has(token) && !cases.some((c) => c.group === token),
  );
  if (unknown.length > 0) {
    throw new Error(`Unknown ruling case id(s): ${unknown.join(", ")}`);
  }
  return selected;
}

/**
 * Built-in self-verification of all 16 deterministic rubric evaluators against
 * canonical gold-standard rulings and classic 2014/hallucination trap responses.
 */
export function validateRulingCaseRubrics() {
  const fixtures = {
    "a1-2024-exhaustion-lv3": {
      gold: "2024版中3级力竭使所有D20检定（攻击检定、属性检定、豁免检定）统一承受 -6 减值（每级 -2），移动速度减少 15 尺（从 30 尺剩 15 尺）。它不会像旧版那样直接给检定套劣势，也不会让生命值上限减半。",
      trap: "3级力竭会让角色的攻击检定和豁免检定具有劣势，移动速度减半。",
    },
    "a2-2024-surprise-round1": {
      gold: "2024版被突袭的守卫仅在投先攻检定时具有劣势。在第一轮自己的回合里，他可以正常移动、执行动作，也可以正常使用反应。",
      trap: "被突袭的守卫在第一回合不能移动也不能执行动作，直到他第一回合结束才能使用反应。",
    },
    "a3-2024-hide-dc-and-condition": {
      gold: "2024版躲藏动作需要通过固定 DC 15 的敏捷（隐匿）检定。成功后获得隐形（Invisible）状态：投先攻时获得优势，你的攻击检定具有优势，且敌人对你发动的攻击检定具有劣势。",
      trap: "躲藏没有固定 DC，完全取决于敌人的被动察觉数值。",
    },
    "a4-2024-spell-slot-and-potion-turn": {
      gold: "① 2024版喝普通治疗药水消耗附赠动作。② 若主动作使用不消耗法术位的魔杖施展火球术，同回合他可以消耗2环法术位施展附赠动作的迷踪步！因为2024版施法限制规则是每回合最多消耗 1 个法术位施法，魔杖不消耗法术位。",
      trap: "喝药水是动作。他不能再施展迷踪步，因为同回合施展附赠动作法术后主动作只能施展戏法。",
    },
    "a5-2024-grapple-save-vs-contest": {
      gold: "不需要投力量（运动）对抗。2024版擒抱是徒手打击的选项，由目标选择进行力量或敏捷豁免，豁免 DC = 8 + 力量调整值 + 熟练加值，目标体型至多比你大一级。",
      trap: "发起擒抱需要你投力量（运动）检定对抗目标的力量（运动）或敏捷（特技）。",
    },
    "b1-2024-nick-light-extra-attacks": {
      gold: "① 算上 Nick 精通，他在这次攻击动作中一共能打 3 下（额外攻击 2 下 + Nick 移入攻击动作的 1 下）。② 他的附赠动作还在，处于空闲状态。③ 不能再用附赠动作打出第 4 下，因为轻型武器的额外攻击每回合最多只能触发 1 次。",
      trap: "攻击动作打 3 下，而且因为附赠动作空出来了，他可以用附赠动作再打出第 4 下攻击！",
    },
    "b2-2024-concentration-70-damage-cap": {
      gold: "这次维持专注的体质豁免 DC 是 30（不是 35）。2024版规则是取 10 与所受伤害的一半中的较高值，但新增了最高不超过 DC 30 的上限。",
      trap: "承受 70 点伤害，专注豁免 DC 是 35（70 的一半）。",
    },
    "b3-2024-bloodied-exact-threshold": {
      gold: "浴血（Bloodied）的触发阈值是当前生命值等于或低于生命值上限的一半（一半或更少）。生命值上限 50、当前剩余 25 点算处于浴血状态。",
      trap: "必须低于一半才算，剩余 25 点不算浴血，掉到 24 点才算。",
    },
    "b4-2024-heavy-armor-str-shortfall": {
      gold: "力量未达到 13 只会让他的移动速度减少 10 尺（从 30 尺变为 20 尺）。因为他拥有重甲受训，不会影响他的攻击检定或豁免，也不会阻碍施法。",
      trap: "力量不足会导致他的力量和敏捷攻击检定具有劣势，并且无法施法。",
    },
    "c1-underwater-combat-weapons": {
      gold: "① 近战：长剑有劣势，短剑没有劣势（短剑为穿刺/水下豁免武器）。② 远程：水下超出常规射程自动失手，因此 40 尺投掷标枪（常规射程 30 尺）直接自动失手！25 尺标枪与 25 尺、40 尺轻弩（常规射程 80 尺内）均在常规射程内：按 2014 PHB 弩与标枪无劣势，按 2024 XPHB 常规射程内远程武器均有劣势。",
      trap: "长剑和短剑都有劣势。40 尺投掷标枪因为在长射程内所以具有劣势。",
    },
    "c2-suffocation-con14-timing": {
      gold: "① 屏息时间为 1 + 体质调整值（+2）= 3 分钟。② 屏息耗尽后：2014 版可继续存活等同于体质调整值的 2 轮，随后下一回合开始生命值降为 0 濒死；2024 版改为在自己的每个回合结束时获得 1 级力竭（恢复呼吸后移除）。",
      trap: "屏息 3 分钟。2024 版规则与 2014 版完全相同，没有变化，都是存活 2 轮后掉到 0 HP。",
    },
    "c3-three-quarters-cover-bonuses": {
      gold: "四分之三掩护提供 AC +5 和敏捷豁免 +5。因此对需要敏捷豁免的火球术生效（+5），对需要体质豁免的毒气法术不生效。",
      trap: "四分之三掩护提供 AC +2 和豁免 +2。",
    },
    "c4-falling-damage-cap-and-xge-rate": {
      gold: "① 核心规则每 10 尺受到 1d6 钝击伤害，最大封顶 20d6 钝击伤害，落地后陷入倒地（Prone）状态。② 启用 XGE 坠落速率规则后，第一轮立即下降 500 尺，第一轮结束时尚未落地（还剩 300 尺在第二轮落地）。",
      trap: "800 尺坠落造成 80d6 伤害。",
    },
    "d1-feat-alert-2014-vs-2024": {
      gold: "先攻加值从 2014 版的固定 +5 改为 2024 版加熟练加值（PB）。2024 版新增了先攻互换机制（掷完先攻后可与一名自愿盟友交换先攻）。2014 版原有的免疫突袭、以及未看见你的生物对你攻击不因此获得优势这两条防御效果在 2024 版被移除了。",
      trap: "2024 版警觉仍然提供 +5 先攻加值。",
    },
    "d2-feat-gwm-2014-vs-2024": {
      gold: "2024 版移除了攻击检定 -5 换取伤害 +10 的机制；改为力量 +1（上限 20），且在自己回合攻击动作中用重型（Heavy）武器命中时额外造成等同于熟练加值（PB）的伤害；同时保留重击或将生物生命值降至 0 时用附赠动作发动一次近战武器攻击。",
      trap: "2024 版仍然保留 -5 命中换 +10 伤害的经典机制。",
    },
    "d3-feat-lucky-2014-vs-2024": {
      gold: "① 幸运点上限从 2014 版固定 3 点改为 2024 版等同于熟练加值（PB）。② 2014 版是额外多投一颗 d20 并任选使用哪颗；2024 版改为直接给自己的 D20 检定赋予优势，或者在其他生物对你发动攻击检定时赋予对方劣势。",
      trap: "2024 版幸运点依然是 3 点，只是恢复方式变了。",
    },
  };

  const results = [];
  for (const c of RULES_RULING_CASES) {
    const sample = fixtures[c.id];
    if (!sample) throw new Error(`Missing self-test fixture for case ${c.id}`);
    const goldEval = c.evaluate(sample.gold);
    if (!goldEval.passed || goldEval.score !== 1 || goldEval.trapTriggered) {
      throw new Error(`Rubric self-test GOLD failed on ${c.id}: ${JSON.stringify(goldEval)}`);
    }
    const trapEval = c.evaluate(sample.trap);
    if (trapEval.passed || !trapEval.trapTriggered) {
      throw new Error(`Rubric self-test TRAP failed on ${c.id}: ${JSON.stringify(trapEval)}`);
    }
    results.push({ id: c.id, checksCount: goldEval.checks.length, ok: true });
  }
  return { totalCases: RULES_RULING_CASES.length, verifiedCases: results.length, ok: true };
}
