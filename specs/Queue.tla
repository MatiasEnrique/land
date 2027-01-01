----------------------------- MODULE Queue -----------------------------
EXTENDS Naturals, Sequences, FiniteSets

\* Reviewed is the subset of Items whose author needs an approval.
CONSTANTS Items, Workers, Reviewed, MaxAttempts, MaxLeases, MaxPublications
VARIABLES jobs, publications, history, refusals
vars == <<jobs, publications, history, refusals>>

\* One team, repository and destination. All items start submitted.
\* An attempt names an immutable source. Lease numbers never repeat per item.
\* Approved holds the attempts of an item that passed their review.
Entry(i) == IF i \in Reviewed THEN "review" ELSE "merge"

Init ==
  /\ jobs = [i \in Items |->
       [state |-> "queued", attempt |-> 1, owners |-> {}, lease |-> 0,
        queue |-> Entry(i), approved |-> {}]]
  /\ publications = <<>>
  /\ history = <<>>
  /\ refusals = {}

Claim(i, w) ==
  /\ jobs[i].state = "queued"
  /\ jobs[i].lease < MaxLeases
  /\ jobs' = [jobs EXCEPT ![i].state = "claimed",
                         ![i].owners = @ \cup {w}, ![i].lease = @ + 1]
  /\ UNCHANGED <<publications, history, refusals>>

\* Expiration and voluntary release both invalidate the reservation.
Return(i, state) ==
  /\ jobs[i].state = "claimed"
  /\ jobs' = [jobs EXCEPT ![i].state = state, ![i].owners = {}]
  /\ UNCHANGED <<publications, history, refusals>>

\* The reviewer ends its own claim. Whoever integrates needs another one.
Approve(i) ==
  /\ jobs[i].state = "claimed"
  /\ jobs[i].queue = "review"
  /\ jobs' = [jobs EXCEPT ![i].state = "queued", ![i].owners = {}, ![i].queue = "merge",
                         ![i].approved = @ \cup {jobs[i].attempt}]
  /\ UNCHANGED <<publications, history, refusals>>

Cancel(i) ==
  /\ jobs[i].state \in {"queued", "claimed"}
  /\ jobs' = [jobs EXCEPT ![i].state = "cancelled", ![i].owners = {}]
  /\ UNCHANGED <<publications, history, refusals>>

\* A correction is another source, so it enters through the same queue as the first.
Retry(i) ==
  /\ jobs[i].state = "conflict"
  /\ jobs[i].attempt < MaxAttempts
  /\ jobs' = [jobs EXCEPT ![i].state = "queued", ![i].attempt = @ + 1, ![i].queue = Entry(i)]
  /\ UNCHANGED <<publications, history, refusals>>

\* A publication ID represents a specific candidate and the base it used.
Start(batch, w, tokens) ==
  /\ jobs' = [i \in Items |-> IF i \in batch
              THEN [jobs[i] EXCEPT !.state = "publishing"] ELSE jobs[i]]
  /\ publications' = Append(publications,
      [items |-> batch, actor |-> w, leases |-> tokens, base |-> Len(history),
       attempts |-> [i \in batch |-> jobs[i].attempt], outcome |-> "pending"])
  /\ UNCHANGED <<history, refusals>>

Begin ==
  /\ Len(publications) < MaxPublications
  /\ \E w \in Workers, batch \in SUBSET Items :
       /\ batch # {}
       /\ \A i \in batch :
            jobs[i].state = "claimed" /\ jobs[i].owners = {w} /\ jobs[i].queue = "merge"
       /\ \E tokens \in [batch -> 1..MaxLeases] :
            /\ \A i \in batch : tokens[i] = jobs[i].lease
            /\ Start(batch, w, tokens)

\* Git and Land are separate. Zero represents an unrelated fast-forward.
Landed(p) == \E n \in DOMAIN history : history[n] = p

Advance ==
  /\ ~Landed(0)
  /\ history' = Append(history, 0)
  /\ UNCHANGED <<jobs, publications, refusals>>

CanPush(p) ==
  /\ publications[p].outcome = "pending"
  /\ publications[p].base = Len(history)
  /\ p \notin refusals

Push(p) ==
  /\ CanPush(p)
  /\ history' = Append(history, p)
  /\ UNCHANGED <<jobs, publications, refusals>>

\* A definitive rejection of the only push can leave the base unchanged.
\* A timeout provides no such evidence and leaves CanPush enabled.
Refuse(p) ==
  /\ CanPush(p)
  /\ refusals' = refusals \cup {p}
  /\ UNCHANGED <<jobs, publications, history>>

Resolve(p, result) ==
  /\ publications' = [publications EXCEPT ![p].outcome = result]
  /\ jobs' = [i \in Items |-> IF i \in publications[p].items
       THEN [jobs[i] EXCEPT !.state = IF result = "accepted" THEN "integrated" ELSE "queued",
                            !.owners = {}]
       ELSE jobs[i]]
  /\ UNCHANGED <<history, refusals>>

Finish(p) ==
  /\ publications[p].outcome = "pending"
  /\ \/ /\ Landed(p)
        /\ Resolve(p, "accepted")
     \/ /\ ~Landed(p)
        /\ (p \in refusals \/ publications[p].base < Len(history))
        /\ Resolve(p, "rejected")

Done ==
  /\ \A i \in Items :
       \/ jobs[i].state \in {"cancelled", "integrated"}
       \/ jobs[i].state = "conflict" /\ jobs[i].attempt = MaxAttempts
  /\ UNCHANGED vars

Next ==
  \/ \E i \in Items :
       \/ \E w \in Workers : Claim(i, w)
       \/ Return(i, "queued")
       \/ Return(i, "conflict")
       \/ Approve(i)
       \/ Cancel(i)
       \/ Retry(i)
  \/ Begin
  \/ Advance
  \/ \E p \in DOMAIN publications : Push(p) \/ Refuse(p) \/ Finish(p)
  \/ Done

Pending(i) == {p \in DOMAIN publications :
  publications[p].outcome = "pending" /\ i \in publications[p].items}

Exclusive ==
  \A i \in Items :
    /\ Cardinality(jobs[i].owners) =
       (IF jobs[i].state \in {"claimed", "publishing"} THEN 1 ELSE 0)
    /\ Cardinality(Pending(i)) = (IF jobs[i].state = "publishing" THEN 1 ELSE 0)

CurrentLease ==
  \A i \in Items : \A p \in Pending(i) :
    /\ publications[p].leases[i] = jobs[i].lease
    /\ publications[p].attempts[i] = jobs[i].attempt
    /\ jobs[i].owners = {publications[p].actor}

\* No source of a reviewed author is published without its own approval.
ReviewedFirst ==
  \A p \in DOMAIN publications : \A i \in publications[p].items \cap Reviewed :
    publications[p].attempts[i] \in jobs[i].approved

Commits(i) == {n \in DOMAIN history :
  IF history[n] = 0 THEN FALSE ELSE i \in publications[history[n]].items}

AtMostOnce == \A i \in Items : Cardinality(Commits(i)) <= 1

Truthful ==
  /\ \A p \in DOMAIN publications :
       /\ publications[p].outcome = "accepted" => Landed(p)
       /\ p \in refusals => ~Landed(p)
       /\ publications[p].outcome = "rejected" =>
            (~Landed(p) /\ (p \in refusals \/ publications[p].base < Len(history)))
  /\ \A i \in Items :
       /\ (jobs[i].state = "integrated") =
          (\E p \in DOMAIN publications :
            publications[p].outcome = "accepted" /\ i \in publications[p].items)
       /\ jobs[i].state = "cancelled" => Commits(i) = {}
=========================================================================
