import { Navigate, useParams } from 'react-router'
export default function PlanPage() {
  const { planId } = useParams()
  return (
    <Navigate
      replace
      to={planId && /^[1-9]\d*$/.test(planId) ? '/requests?plan=' + planId : '/requests'}
    />
  )
}
