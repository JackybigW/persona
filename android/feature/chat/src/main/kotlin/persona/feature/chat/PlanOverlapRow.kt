package persona.feature.chat

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import persona.core.contracts.generated.PlanOverlapCertainty
import persona.core.designsystem.JButton
import persona.core.designsystem.JButtonKind
import persona.core.designsystem.JButtonSize
import persona.core.designsystem.JNotice
import persona.core.designsystem.Status
import persona.core.designsystem.Tokens

@Composable
internal fun PlanOverlapRow(controller: PlanPermissionController, index: Int, enabled: Boolean) {
    val task = controller.plan.tasks[index]
    val match = controller.overlaps.matches[index]
    val covered = task.coveredBy
    if (match == null && covered == null && task.skipped != true) return

    val title = (covered?.todoTitle ?: match?.todoTitle)?.takeIf(String::isNotBlank)
    val target = (covered?.todoId ?: match?.todoId)?.raw?.takeIf(String::isNotBlank)
    val selected = index in controller.overlaps.selection.allowOverlapIndices
    val status = when {
        covered != null || match?.certainty == PlanOverlapCertainty.Confirmed -> R.string.chat_plan_overlap_covered
        selected -> R.string.chat_plan_overlap_separate
        else -> R.string.chat_plan_overlap_skipped
    }
    Column(verticalArrangement = Arrangement.spacedBy(Tokens.Space.xs)) {
        JNotice(
            text = stringResource(status),
            title = title?.let { stringResource(R.string.chat_plan_overlap_match, it) },
            status = if (controller.overlaps.canChoose(index)) Status.NeedsYou else Status.Unknown,
            actionLabel = target?.let { stringResource(R.string.chat_tasks_open_task) },
            onAction = target?.let { { controller.host.sheet.value = TaskSheet.Task(it) } },
            inlineAction = true,
            modifier = Modifier.testTag("plan-overlap-notice-$index"),
        )
        if (controller.overlaps.canChoose(index)) {
            val confirm = { controller.setOverlapAllowed(index, separate = !selected) }
            JButton(
                text = stringResource(if (selected) R.string.chat_plan_overlap_skip else R.string.chat_plan_overlap_allow),
                onClick = confirm,
                modifier = Modifier.testTag("plan-overlap-toggle-$index"),
                kind = JButtonKind.Secondary, size = JButtonSize.Medium, enabled = enabled,
            )
        }
    }
}
