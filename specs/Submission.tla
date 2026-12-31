---------------------------- MODULE Submission ----------------------------
EXTENDS Naturals, Sequences, FiniteSets

\* One team, repository and SHA. Each request uses a distinct key and author.
\* A row index stands for the IDs of the implementation and its first attempt.
CONSTANTS Requests, Targets
VARIABLES target, missed, rows, replies
vars == <<target, missed, rows, replies>>

Init ==
  /\ target = [r \in Requests |-> 0]
  /\ missed = {}
  /\ rows = <<>>
  /\ replies = [r \in Requests |-> [id |-> 0, created |-> FALSE, state |-> "unset"]]

Matching(t) ==
  {i \in DOMAIN rows : rows[i].target = t /\ rows[i].state # "cancelled"}

\* An early read can observe an empty slot before another submit commits.
Probe(r, t) ==
  /\ target[r] = 0
  /\ target' = [target EXCEPT ![r] = t]
  /\ missed' = IF Matching(t) = {} THEN missed \cup {r} ELSE missed
  /\ UNCHANGED <<rows, replies>>

Ready(r) == target[r] # 0 /\ replies[r].id = 0

Create(r) ==
  /\ rows' = Append(rows, [target |-> target[r], author |-> r, state |-> "queued"])
  /\ replies' = [replies EXCEPT ![r] = [id |-> Len(rows) + 1, created |-> TRUE, state |-> "queued"]]
  /\ UNCHANGED <<target, missed>>

\* Decide at write time, even when the earlier probe missed.
Submit(r) ==
  /\ Ready(r)
  /\ IF Matching(target[r]) = {}
     THEN Create(r)
     ELSE \E i \in Matching(target[r]) :
            /\ replies' = [replies EXCEPT ![r] = [id |-> i, created |-> FALSE, state |-> rows[i].state]]
            /\ UNCHANGED <<target, missed, rows>>

Close(i, s) ==
  /\ rows[i].state = "queued"
  /\ rows' = [rows EXCEPT ![i].state = s]
  /\ UNCHANGED <<target, missed, replies>>

Next ==
  \/ \E r \in Requests, t \in Targets : Probe(r, t)
  \/ \E r \in Requests : Submit(r)
  \/ \E i \in DOMAIN rows, s \in {"integrated", "cancelled"} : Close(i, s)
  \/ /\ \A r \in Requests : replies[r].id # 0
     /\ UNCHANGED vars

UniqueVersion == \A t \in Targets : Cardinality(Matching(t)) <= 1

OriginalAuthor ==
  /\ \A i \in DOMAIN rows :
       /\ replies[rows[i].author].created
       /\ replies[rows[i].author].id = i
  /\ \A r \in Requests : replies[r].id # 0 =>
       /\ rows[replies[r].id].target = target[r]
       /\ replies[r].created = (rows[replies[r].id].author = r)

\* Negative control. Relying on the early read can create two entries.
StaleInsert ==
  \/ Next
  \/ \E r \in missed : Ready(r) /\ Create(r)

\* Negative control. A duplicate overwrites the original author.
ReplaceAuthor ==
  \/ Next
  \/ \E r \in Requests : \E i \in Matching(target[r]) :
       /\ Ready(r)
       /\ rows' = [rows EXCEPT ![i].author = r]
       /\ replies' = [replies EXCEPT ![r] = [id |-> i, created |-> FALSE, state |-> rows[i].state]]
       /\ UNCHANGED <<target, missed>>

\* Witness. The second submit can identify an already integrated version.
NeverShared ==
  ~(\E i \in DOMAIN rows :
     /\ rows[i].state = "integrated"
     /\ \A r \in Requests : replies[r].id = i
     /\ \E r \in Requests : replies[r].state = "integrated")
===========================================================================
