import { Link, useNavigate, useParams, useSearchParams } from 'react-router'

import { TaskDetailView } from '../../components/TaskDetail'
import { useCopy } from '../../lib/copy'
import { useEscape } from '../../lib/keys'

/** A task on a page of its own: the link the inbox and a shared address use. */
export default function TaskPage() {
  const id = Number(useParams().id)
  const navigate = useNavigate()
  const pass = Number(useSearchParams()[0].get('pass'))
  const { t } = useCopy()
  useEscape(() => void navigate('/engineering'))
  return (
    <div className="h-[calc(100vh-8.75rem)]">
      {/* A key per task: only the id changes between two tasks, and what was typed for one stays with it. */}
      <TaskDetailView
        key={id}
        id={id}
        workbench
        focusRun={Number.isInteger(pass) && pass > 0 ? pass : undefined}
        above={
          <Link to="/engineering" className="text-sm text-muted-foreground hover:text-foreground">
            {t.work.backToBoard}
          </Link>
        }
      />
    </div>
  )
}
