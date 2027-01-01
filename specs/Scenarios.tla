---------------------------- MODULE Scenarios ----------------------------
EXTENDS Queue

\* Deliberately broken transitions. Each must produce a counterexample.

\* The same integrator held a previous lease and sends its old request.
StaleClaim ==
  \/ Next
  \/ /\ Len(publications) < MaxPublications
     /\ \E i \in Items, w \in Workers :
          /\ jobs[i].state = "claimed" /\ jobs[i].owners = {w}
          /\ jobs[i].lease > 1
          /\ Start({i}, w, [j \in {i} |-> 1])

\* The candidate includes all three items, but a per-row update silently
\* skips one cancellation and authorizes the remaining two.
PartialBatch ==
  \/ Next
  \/ /\ Len(publications) < MaxPublications
     /\ \E c \in Items, w \in Workers :
          /\ jobs[c].state = "cancelled"
          /\ jobs[c].lease > 0
          /\ \A i \in Items \ {c} : jobs[i].state = "claimed" /\ jobs[i].owners = {w}
          /\ jobs' = [i \in Items |-> IF i = c THEN jobs[i]
                       ELSE [jobs[i] EXCEPT !.state = "publishing"]]
          /\ publications' = Append(publications,
               [items |-> Items, actor |-> w, base |-> Len(history),
                leases |-> [i \in Items |-> jobs[i].lease],
                attempts |-> [i \in Items |-> jobs[i].attempt], outcome |-> "pending"])
          /\ UNCHANGED <<history, refusals>>

\* The response was lost. Looking at just the tip can resubmit a landed item.
TipOnly ==
  \/ Next
  \/ \E p \in DOMAIN publications :
       /\ publications[p].outcome = "pending"
       /\ publications[p].base < Len(history)
       /\ history[Len(history)] # p
       /\ Resolve(p, "rejected")

\* A duplicate publication ID skips INSERT, then UPDATE attaches an item
\* which was never in the original candidate.
ReusedId ==
  \/ Next
  \/ \E p \in DOMAIN publications, i \in Items :
       /\ publications[p].outcome = "pending"
       /\ i \notin publications[p].items
       /\ jobs[i].state = "claimed"
       /\ jobs[i].owners = {publications[p].actor}
       /\ jobs' = [jobs EXCEPT ![i].state = "publishing"]
       /\ UNCHANGED <<publications, history, refusals>>

\* A timeout is incorrectly treated as a definitive rejection.
TimeoutReject ==
  \/ Next
  \/ \E p \in DOMAIN publications :
       /\ CanPush(p)
       /\ Resolve(p, "rejected")

\* The claim of the reviewer is used to publish, without an approval.
SkipReview ==
  \/ Next
  \/ /\ Len(publications) < MaxPublications
     /\ \E i \in Items, w \in Workers :
          /\ jobs[i].state = "claimed" /\ jobs[i].owners = {w}
          /\ Start({i}, w, [j \in {i} |-> jobs[i].lease])

\* A correction inherits the approval of the source that it replaces.
KeepApproval ==
  \/ Next
  \/ \E i \in Items :
       /\ jobs[i].state = "conflict"
       /\ jobs[i].attempt < MaxAttempts
       /\ jobs' = [jobs EXCEPT ![i].state = "queued", ![i].attempt = @ + 1]
       /\ UNCHANGED <<publications, history, refusals>>

\* Witness. A change can be approved, returned, corrected, approved again and published.
NeverReviewedTwice ==
  ~(\E i \in Reviewed : jobs[i].state = "integrated" /\ jobs[i].approved = {1, 2})

\* After an explicit rejection a new lease can be granted on the same base.
NeverReclaimed ==
  ~(\E p \in refusals :
     /\ publications[p].outcome = "rejected"
     /\ publications[p].base = Len(history)
     /\ \E i \in publications[p].items :
          /\ jobs[i].state = "claimed"
          /\ jobs[i].lease > publications[p].leases[i])

\* Restrict the witness search to histories that stop moving once the
\* integrator confirms. Any later tip must have arrived before confirmation.
LateConfirmation ==
  /\ Next
  /\ (\E p \in DOMAIN publications : publications[p].outcome = "accepted")
     => UNCHANGED history

NeverRecovered ==
  ~(\E p \in DOMAIN publications :
     /\ publications[p].items = Items
     /\ publications[p].outcome = "accepted"
     /\ Landed(p)
     /\ history[Len(history)] # p)
=========================================================================
